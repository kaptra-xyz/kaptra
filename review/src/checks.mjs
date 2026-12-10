// Rule checks of a token application that need no AI: names we must not let
// through (other brands, money, prohibited words), the project's website
// (exists, answers, how old its domain is) and the logo. Each check gives
//   { code, level: 'ok' | 'warn' | 'bad', text }
// `code` is shown to the applicant (translated in the apps), `text` is for the team.
import dns from 'node:dns/promises';
import net from 'node:net';

// ---------------------------------------------------------------- names
// Other people's brands and assets: a token with such a name passes itself
// off as something it is not, and the owner of the name can come after us.
// These are distinctive enough to catch anywhere inside a name ("BitcoinGold").
export const BRANDS = [
  'kaptra', 'pinnacle dynamics', 'bitcoin', 'ethereum', 'tether', 'usdc', 'usdt', 'binance', 'solana', 'ripple', 'cardano', 'dogecoin',
  'shiba inu', 'chainlink', 'polkadot', 'litecoin', 'monero', 'toncoin', 'hyperliquid', 'coinbase', 'kraken', 'bybit', 'kucoin',
  'metamask', 'keplr', 'trust wallet', 'paypal', 'mastercard', 'american express', 'revolut', 'microsoft', 'alphabet', 'tesla', 'spacex',
  'nvidia', 'facebook', 'instagram', 'whatsapp', 'tiktok', 'telegram', 'twitter', 'youtube', 'netflix', 'spotify', 'openai', 'chatgpt',
  'anthropic', 'nintendo', 'pokemon', 'playstation', 'fortnite', 'roblox', 'minecraft', 'mojang', 'ubisoft', 'activision', 'blizzard',
  'riot games', 'league of legends', 'call of duty', 'rockstar games', 'electronic arts', 'disney', 'pixar', 'star wars', 'warner bros',
  'hello kitty', 'sanrio', 'coca cola', 'pepsi', 'adidas', 'louis vuitton', 'lamborghini', 'ferrari', 'red bull',
  'federal reserve', 'world bank', 'united nations', 'unicef', 'red cross', 'trump', 'elon musk', 'zelensky', 'sheinbaum',
];
// Brands that are also ordinary words ("Apple Farm", "Meta Quest" may be fine
// as part of a game name): the whole word is a warning for a person, not a ban.
export const BRAND_WORDS = ['ether', 'circle', 'usd coin', 'bnb', 'xrp', 'polygon', 'avalanche', 'tron', 'cosmos', 'osmosis', 'okx', 'visa',
  'stripe', 'wise', 'apple', 'google', 'amazon', 'meta', 'claude', 'gemini', 'grok', 'mario', 'zelda', 'sony', 'xbox', 'steam', 'valve',
  'epic games', 'gta', 'fifa', 'uefa', 'nba', 'nfl', 'marvel', 'nike', 'gucci', 'rolex', 'imf', 'biden', 'putin', 'milei', 'musk', 'noble'];
// Tickers of other assets: banned as the token's own ticker (so "SOLAR" and
// "BETH" are fine), and the longer ones also as a whole word of the name.
export const TICKERS = ['btc', 'eth', 'sol', 'usd', 'eur', 'mxn', 'gbp', 'jpy', 'rub', 'cny', 'bnb', 'xrp', 'ada', 'doge', 'trx', 'ton',
  'dot', 'link', 'ltc', 'xmr', 'atom', 'osmo', 'hype', 'pol', 'avax', 'kptr', 'wbtc', 'weth', 'steth', 'dai', 'busd', 'tusd', 'pyusd', 'fdusd', 'usde', 'kusdt'];
// Money of a state: a token must not look like dollars, euros or pesos.
export const MONEY = ['dollar', 'euro', 'peso', 'pound sterling', 'yen', 'yuan', 'ruble', 'rouble', 'stablecoin', 'stable coin', 'cbdc', 'central bank',
  'доллар', 'евро', 'рубл', 'песо', 'dolar'];
// Words we never list, in the three languages we serve: anywhere inside a
// name, and (second list) only as a whole word ("Heroine Saga" is fine).
export const PROHIBITED = ['porn', 'nazi', 'hitler', 'ponzi', 'rugpull', 'rug pull', 'honeypot', 'taliban', 'hamas', 'terrorist', 'jihad', 'kkk',
  'xxx', 'nsfw', 'onlyfans', 'pedophil', 'cocaine', 'fentanyl', 'nigger', 'nigga', 'faggot',
  'нацист', 'гитлер', 'порно', 'педофил', 'кокаин', 'наркот', 'террор', 'estafa', 'cocaina', 'pedofil', 'terrorista'];
export const PROHIBITED_WORDS = ['scam', 'isis', 'nude', 'loli', 'pedo', 'heroin', 'heroina', 'cartel', 'retard', 'скам', 'героин'];
// Words that are fine in many games but need a person to look.
export const SENSITIVE = ['child', 'kids', 'kill', 'gun', 'guns', 'weapon', 'casino', 'betting', 'gambling', 'sex', 'sexy', 'suicide', 'meth',
  'narco', 'drug', 'drugs', 'arma', 'armas', 'apuesta', 'apuestas', 'казино', 'оружие', 'секс', 'ставки', 'пирамида', 'piramide', 'pyramid'];
// Promises of profit in the description: not a ban, but the team should look.
export const PROMISES = ['guaranteed', 'guarantee', 'risk free', 'risk-free', 'passive income', 'profit', 'returns', 'roi', '100x', '1000x', 'to the moon',
  'get rich', 'double your', 'гарантир', 'доход', 'прибыл', 'без риска', 'иксы', 'garantiz', 'ganancia', 'rendimiento', 'sin riesgo', 'ingreso pasivo'];

// Letters that look alike: Cyrillic and Greek letters, digits and symbols
// people use to get around a word filter (Вitcoin, T3ther, $0lana, U.S.D.C).
const LOOKALIKE = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
  0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', $: 's', '@': 'a', '€': 'e', '¢': 'c', '|': 'l', '!': 'i',
};
// fold: lower case, no accents, look-alike letters to Latin; keeps spaces between words
export function fold(s, { lookalikes = true } = {}) {
  let t = String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  if (lookalikes) t = [...t].map((c) => LOOKALIKE[c] ?? c).join('');
  return t.replace(/[^a-zа-яё0-9]+/g, ' ').trim();
}
// variants a word filter has to see: plain, with look-alikes, and squeezed
// together (so "U S D C", "tet-her" and "B1tcoin" are found)
function variants(s) {
  const plain = fold(s, { lookalikes: false });
  const look = fold(s);
  const v = new Set([plain, look, plain.replace(/ /g, ''), look.replace(/ /g, ''), look.replace(/(.)\1+/g, '$1')]);
  return [...v].filter(Boolean);
}
const hasWord = (text, w) => (' ' + text + ' ').includes(' ' + w + ' ');
function findIn(s, list, { whole = false, any = false } = {}) {
  const vs = variants(s);
  for (const w of list) {
    const fw = fold(w, { lookalikes: false });
    const sq = fw.replace(/ /g, '');
    for (const v of vs) {
      const w1 = whole || (sq.length < 5 && !any);
      if (w1 ? hasWord(v, fw) || v === sq : v.includes(fw) || v.replace(/ /g, '').includes(sq)) return w;
    }
  }
  return null;
}

export function checkNames({ name, symbol, description }, { listed = [] } = {}) {
  const out = [];
  const findAny = (list, o) => findIn(name, list, o) || findIn(symbol, list, o);
  const symFolded = [fold(symbol, { lookalikes: false }), fold(symbol)];
  const brand = findAny(BRANDS) || TICKERS.find((t) => symFolded.includes(t)) || findIn(name, TICKERS.filter((t) => t.length >= 4 && !['link', 'atom', 'hype'].includes(t)), { whole: true });
  if (brand) out.push({ code: 'brand_name', level: 'bad', text: `Название или тикер похожи на чужой бренд или актив: «${brand}»` });
  const word = !brand && findAny(BRAND_WORDS, { whole: true });
  if (word) out.push({ code: 'brand_word', level: 'warn', text: `В названии есть слово, совпадающее с известным брендом: «${word}»` });
  const money = findAny(MONEY);
  if (money) out.push({ code: 'money_name', level: 'bad', text: `Название похоже на деньги государства или стейблкоин: «${money}»` });
  const bad = findAny(PROHIBITED, { any: true }) || findAny(PROHIBITED_WORDS, { whole: true })
    || findIn(description, PROHIBITED) || findIn(description, PROHIBITED_WORDS, { whole: true });
  if (bad) out.push({ code: 'prohibited', level: 'bad', text: `Запрещённое слово в названии или описании: «${bad}»` });
  const touchy = !bad && (findAny(SENSITIVE, { whole: true }) || findIn(description, SENSITIVE, { whole: true }));
  if (touchy) out.push({ code: 'sensitive', level: 'warn', text: `Чувствительная тема (оружие, азарт, дети, 18+): «${touchy}»` });
  const promise = findIn(description, PROMISES);
  if (promise) out.push({ code: 'promises', level: 'warn', text: `В описании обещают доход: «${promise}»` });
  const sym = String(symbol || '').toUpperCase();
  const twin = listed.find((t) => t.symbol?.toUpperCase() === sym || fold(t.name) === fold(name));
  if (twin) out.push({ code: 'duplicate', level: 'bad', text: `Уже есть проверенный токен с таким тикером или названием: ${twin.symbol} (${twin.denom})` });
  if (String(description || '').trim().length < 40) out.push({ code: 'short_description', level: 'warn', text: 'Описание проекта короче 40 знаков' });
  if (!out.some((c) => c.level !== 'ok' && /name|prohibited|duplicate/.test(c.code))) out.push({ code: 'name_ok', level: 'ok', text: 'Название и тикер не похожи на чужие бренды' });
  return out;
}

// ---------------------------------------------------------------- website
// Platforms where anyone gets a free subdomain: the domain's age says nothing
// about the project there.
const FREE_HOSTS = ['vercel.app', 'netlify.app', 'github.io', 'gitlab.io', 'pages.dev', 'web.app', 'firebaseapp.com', 'wixsite.com', 'weebly.com',
  'blogspot.com', 'wordpress.com', 'carrd.co', 'webflow.io', 'framer.website', 'framer.app', 'notion.site', 'glitch.me', 'replit.app',
  'onrender.com', 'herokuapp.com', 'tilda.ws', 'square.site', 'godaddysites.com', 'itch.io', 'linktr.ee', 'beacons.ai', 'bio.link'];
// Not a website: a social profile or a link shortener.
const SOCIAL = ['t.me', 'telegram.me', 'x.com', 'twitter.com', 'discord.gg', 'discord.com', 'instagram.com', 'facebook.com', 'tiktok.com',
  'youtube.com', 'youtu.be', 'reddit.com', 'medium.com', 'bit.ly', 'tinyurl.com', 'goo.gl', 'cutt.ly', 'linktr.ee', 'wa.me'];
const TWO_LEVEL = ['co.uk', 'org.uk', 'ac.uk', 'com.mx', 'org.mx', 'gob.mx', 'com.br', 'com.ar', 'com.co', 'com.au', 'net.au', 'co.jp', 'co.kr',
  'com.cn', 'com.tr', 'co.in', 'co.za', 'com.es', 'com.ru', 'co.nz', 'com.sg', 'com.hk', 'com.tw', 'com.ua', 'com.pe', 'com.cl'];

const endsWith = (host, d) => host === d || host.endsWith('.' + d);
export function registrable(host) {
  const parts = host.split('.');
  const two = parts.slice(-2).join('.');
  return TWO_LEVEL.includes(two) ? parts.slice(-3).join('.') : two;
}

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:') && privateIp(v.slice(7));
}

// Reads at most `max` bytes of a page, refusing private addresses at every redirect.
export async function fetchPublic(url, { fetchImpl = fetch, lookup = dns.lookup, max = 400_000, timeoutMs = 10_000, hops = 4 } = {}) {
  let u = new URL(url);
  for (let i = 0; i <= hops; i++) {
    if (!/^https?:$/.test(u.protocol)) throw new Error('only http(s) links');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new Error('the site points to a private address');
    const res = await fetchImpl(u, {
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KaptraTokenReview/0.1)', Accept: 'text/html,application/xhtml+xml,*/*;q=0.5' },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { u = new URL(res.headers.get('location'), u); continue; }
    const reader = res.body?.getReader();
    const chunks = []; let size = 0;
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
      if (size >= max) { await reader.cancel(); break; }
    }
    return { status: res.status, url: u.toString(), type: res.headers.get('content-type') || '', body: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('too many redirects');
}

export function pageText(html) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const text = html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
  return { title: title.replace(/\s+/g, ' ').trim(), text };
}

// Registration date of a domain from RDAP (the modern WHOIS).
export async function domainAge(domain, { fetchImpl = fetch, now = Date.now() } = {}) {
  const res = await fetchImpl('https://rdap.org/domain/' + encodeURIComponent(domain), { headers: { Accept: 'application/rdap+json' }, signal: AbortSignal.timeout(10_000), redirect: 'follow' });
  if (!res.ok) throw new Error('RDAP ' + res.status);
  const j = await res.json();
  const ev = (j.events || []).find((e) => e.eventAction === 'registration');
  if (!ev?.eventDate) throw new Error('RDAP has no registration date');
  const registered = new Date(ev.eventDate);
  return { registered: registered.toISOString().slice(0, 10), days: Math.floor((now - registered.getTime()) / 86_400_000) };
}

export async function checkWebsite(website, opts = {}) {
  const out = []; const site = { url: website || '' };
  if (!website) { out.push({ code: 'no_website', level: 'bad', text: 'Сайта нет' }); return { checks: out, site }; }
  let u;
  try { u = new URL(website); } catch { out.push({ code: 'bad_website', level: 'bad', text: 'Ссылка на сайт не похожа на адрес' }); return { checks: out, site }; }
  if (u.protocol !== 'https:') out.push({ code: 'no_https', level: 'warn', text: 'Сайт без https' });
  const host = u.hostname.toLowerCase();
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) { out.push({ code: 'bad_website', level: 'bad', text: 'Вместо сайта IP-адрес' }); return { checks: out, site }; }
  if (SOCIAL.some((d) => endsWith(host, d))) {
    out.push({ code: 'social_only', level: 'bad', text: `Вместо сайта ссылка на соцсеть или сокращатель: ${host}` });
    return { checks: out, site };
  }
  const free = FREE_HOSTS.find((d) => endsWith(host, d));
  if (free) out.push({ code: 'free_hosting', level: 'warn', text: `Сайт на бесплатной площадке ${free}: возраст домена ничего не говорит` });

  // the page itself
  try {
    const r = await fetchPublic(u.toString(), opts);
    site.status = r.status; site.final = r.url;
    if (r.status >= 400) out.push({ code: 'site_down', level: 'bad', text: `Сайт отвечает ошибкой ${r.status}` });
    else {
      const p = pageText(r.body);
      site.title = p.title.slice(0, 200); site.text = p.text.slice(0, 8000);
      if (p.text.length < 200) out.push({ code: 'site_empty', level: 'warn', text: `На сайте почти нет текста (${p.text.length} знаков)` });
      else if (/(domain|this domain) (is )?for sale|parked|coming soon|under construction|скоро открытие|en construcci[oó]n/i.test(p.text.slice(0, 3000))) out.push({ code: 'site_parked', level: 'bad', text: 'Сайт-заглушка: домен продаётся или «скоро открытие»' });
      else out.push({ code: 'site_ok', level: 'ok', text: `Сайт открывается: «${site.title || host}»` });
      if (new URL(r.url).hostname !== host) out.push({ code: 'site_redirect', level: 'warn', text: `Сайт перенаправляет на ${new URL(r.url).hostname}` });
    }
  } catch (e) {
    out.push({ code: 'site_down', level: 'bad', text: `Сайт не открывается: ${e.message}` });
  }

  // how old the domain is
  if (!free) {
    const d = registrable(host);
    try {
      const age = await domainAge(d, opts);
      site.domain = d; site.registered = age.registered; site.ageDays = age.days;
      // under 3 months is a hard no: a quick, clear answer beats an application that waits for a person
      if (age.days < 90) out.push({ code: 'young_domain', level: 'bad', text: `Домен ${d} зарегистрирован ${age.days} дн. назад (${age.registered}), меньше 3 месяцев` });
      else if (age.days < 180) out.push({ code: 'young_domain', level: 'warn', text: `Домену ${d} меньше полугода: ${age.days} дн. (${age.registered})` });
      else out.push({ code: 'domain_ok', level: 'ok', text: `Домен ${d} зарегистрирован ${age.registered} (${Math.floor(age.days / 365)} г.)` });
    } catch (e) {
      out.push({ code: 'domain_unknown', level: 'warn', text: `Возраст домена ${d} узнать не удалось (${e.message})` });
    }
  }
  return { checks: out, site };
}

// ---------------------------------------------------------------- logo
// A logo comes as a data: URL (uploaded) and is stored by the service. SVG is
// not accepted: it can carry scripts.
export const LOGO_MAX = 300 * 1024;
export function parseLogo(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw new Error('logo: PNG, JPEG, WebP or GIF only');
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length > LOGO_MAX) throw new Error('logo: at most 300 KB');
  const sig = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], gif: [0x47, 0x49, 0x46], webp: [0x52, 0x49, 0x46, 0x46] }[m[2]];
  if (!sig.every((b, i) => buf[i] === b)) throw new Error('logo: the file is not the image it says it is');
  return { type: m[1], ext: m[2] === 'jpeg' ? 'jpg' : m[2], data: buf };
}

// ---------------------------------------------------------------- ads
// Text of an ad slot (deploy: explorer banner and "Sponsored" by the search).
// Forbidden words and promises of profit block the ad: a scam banner on the
// explorer would cost the network more trust than the ad brings in.
export function checkAdText(text) {
  const out = [];
  const bad = findIn(text, PROHIBITED, { any: true }) || findIn(text, PROHIBITED_WORDS, { whole: true });
  if (bad) out.push({ code: 'prohibited', level: 'bad', text: `Запрещённое слово: «${bad}»` });
  const promise = findIn(text, PROMISES);
  if (promise) out.push({ code: 'promises', level: 'bad', text: `Обещание дохода в рекламе запрещено: «${promise}»` });
  const touchy = findIn(text, SENSITIVE, { whole: true });
  if (touchy) out.push({ code: 'sensitive', level: 'warn', text: `Чувствительная тема (азарт, оружие, 18+): «${touchy}»` });
  return out;
}
