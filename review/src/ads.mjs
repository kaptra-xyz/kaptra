// Ad slots on the Kaptra explorer (block.<domain>): a banner under the header
// and a "Sponsored" line by the search, like Etherscan has.
//
// Policy: for now the slots show Kaptra's
// own projects (launchpad, new verified tokens, games); later they are sold
// directly to advertisers who pass a check here. No ad networks, no third-party
// scripts, no tracking: the explorer only fetches a JSON list from this service
// and shows text, a picture served from here and a plain link.
import { checkAdText, checkWebsite, parseLogo, registrable } from './checks.mjs';

export const PLACEMENTS = ['header', 'search'];
export const LANGS = ['en', 'es', 'ru'];
export const HOUSE = 'kaptra'; // the built-in advertiser: Kaptra itself, always verified
const TEXT_MAX = { header: 140, search: 90 };
const CTA_MAX = 24;
const PUBLIC_TTL_MS = 15_000; // the public list is rebuilt at most this often (1000 visitors cost one build)

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const day = (s) => {
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error('date: YYYY-MM-DD');
  return d.toISOString();
};
const httpsUrl = (s) => {
  let u;
  try { u = new URL(String(s || '').trim()); } catch { throw new Error('link: a full https:// address'); }
  if (u.protocol !== 'https:') throw new Error('link: https only');
  if (u.username || u.password) throw new Error('link: no user name or password in the address');
  return u;
};
const texts = (input, max, required) => {
  const o = {};
  for (const l of LANGS) o[l] = clean(input?.[l], max);
  if (required && !o.en) throw new Error('text: English is required (Spanish and Russian fall back to it)');
  return o;
};

export class Ads {
  // site: https://kaptra.xyz (the house ads link to its subdomains)
  constructor(store, { checkSite = checkWebsite, site = 'https://kaptra.xyz', tokens = () => [] } = {}) {
    this.store = store; this.checkSite = checkSite; this.tokens = tokens;
    this.site = site.replace(/\/$/, '');
    this.domain = new URL(this.site).hostname;
    const d = store.data;
    d.ads ||= {}; d.advertisers ||= {};
    d.adSettings = { houseFallback: true, ...(d.adSettings || {}) };
    this.cache = null;
  }
  get ads() { return this.store.data.ads; }
  get advertisers() { return this.store.data.advertisers; }
  get settings() { return this.store.data.adSettings; }
  changed() { this.cache = null; this.store.save(); }
  imageUrl(id, base) { return id ? `${base}/api/review/ad-image/${id}` : ''; }

  // ------------------------------------------------------------ advertisers
  // Anyone who buys a slot is a known company or person with a website: the
  // site goes through the same checks as a token's (opens, not parked, domain
  // older than 3 months, not a social profile), then a person on the team
  // marks the advertiser verified. Ads of an unverified advertiser are never shown.
  async putAdvertiser(input) {
    const id = clean(input.id, 40);
    const old = id ? this.advertisers[id] : null;
    if (id && !old) throw new Error('no such advertiser');
    if (id === HOUSE) throw new Error('Kaptra itself is built in');
    const name = clean(input.name, 80);
    if (!name) throw new Error('name is required');
    const website = httpsUrl(input.website).toString();
    const a = {
      id: old?.id || this.store.newId(), name, website,
      contact: clean(input.contact, 200), wallet: clean(input.wallet, 100), note: clean(input.note, 500),
      status: old && old.website === website ? old.status : 'pending',
      checks: old && old.website === website ? old.checks : [], created: old?.created || new Date().toISOString(),
    };
    if (a.wallet && !/^kptr1[02-9ac-hj-np-z]{38,58}$/.test(a.wallet)) throw new Error('wallet: a kptr1... address or empty');
    this.advertisers[a.id] = a;
    if (!a.checks.length) await this.checkAdvertiser(a);
    this.store.record({ who: 'admin', what: 'advertiser saved', note: `${a.name} ${a.website}` });
    this.changed();
    return a;
  }
  async checkAdvertiser(a) {
    try { a.checks = (await this.checkSite(a.website)).checks; } catch (e) { a.checks = [{ code: 'site_check', level: 'warn', text: 'Сайт не удалось проверить: ' + e.message }]; }
    a.checked = new Date().toISOString();
  }
  async recheckAdvertiser(id) {
    const a = this.advertisers[id]; if (!a) throw new Error('no such advertiser');
    await this.checkAdvertiser(a); this.changed(); return a;
  }
  decideAdvertiser(id, decision, note = '') {
    const a = this.advertisers[id]; if (!a) throw new Error('no such advertiser');
    if (!['verify', 'reject'].includes(decision)) throw new Error('decision: verify or reject');
    if (decision === 'verify') {
      const bad = (a.checks || []).filter((c) => c.level === 'bad');
      if (bad.length) throw new Error('the website check failed: ' + bad.map((c) => c.text).join('; ') + '. Fix it or check again.');
    }
    a.status = decision === 'verify' ? 'verified' : 'rejected';
    a.decided = new Date().toISOString(); if (note) a.note = clean(note, 500);
    this.store.record({ who: 'admin', what: 'advertiser ' + a.status, note: `${a.name} ${a.website}` });
    this.changed();
    return a;
  }
  removeAdvertiser(id) {
    const a = this.advertisers[id]; if (!a) throw new Error('no such advertiser');
    if (Object.values(this.ads).some((x) => x.advertiser === id)) throw new Error('remove this advertiser\'s ads first');
    delete this.advertisers[id];
    this.store.record({ who: 'admin', what: 'advertiser removed', note: a.name });
    this.changed();
  }

  // ------------------------------------------------------------ ads
  putAd(input) {
    const id = clean(input.id, 40);
    const old = id ? this.ads[id] : null;
    if (id && !old) throw new Error('no such ad');
    const placement = PLACEMENTS.includes(input.placement) ? input.placement : (() => { throw new Error('placement: header or search'); })();
    const advertiser = clean(input.advertiser, 40) || HOUSE;
    const adv = advertiser === HOUSE ? null : this.advertisers[advertiser];
    if (advertiser !== HOUSE && !adv) throw new Error('no such advertiser');
    const text = texts(input.text, TEXT_MAX[placement], true);
    const cta = texts(input.cta, CTA_MAX, false);
    const url = httpsUrl(input.url);
    // a paid ad links to its advertiser's own site: no bait and switch to another domain later
    if (adv && registrable(url.hostname) !== registrable(new URL(adv.website).hostname)) {
      throw new Error(`link must lead to the advertiser's site (${registrable(new URL(adv.website).hostname)})`);
    }
    const problems = LANGS.flatMap((l) => checkAdText(`${text[l]} ${cta[l]}`));
    const bad = problems.filter((c) => c.level === 'bad');
    if (bad.length) throw new Error(bad.map((c) => c.text).join('; '));
    const start = day(input.start); const end = day(input.end);
    if (start && end && end <= start) throw new Error('the end date must be after the start');
    const weight = Math.min(100, Math.max(1, Math.round(Number(input.weight) || 1)));
    let image = old?.image || '';
    if (input.removeImage) image = '';
    if (input.image) {
      if (placement !== 'header') throw new Error('a picture goes only in the header banner');
      image = this.store.newId(); this.store.putLogo(image, parseLogo(input.image));
    }
    if (placement !== 'header') image = '';
    const ad = {
      id: old?.id || this.store.newId(), placement, advertiser, text, cta, url: url.toString(), image,
      start, end, weight, enabled: input.enabled !== false, warnings: problems.filter((c) => c.level !== 'bad'),
      note: clean(input.note, 500), created: old?.created || new Date().toISOString(), updated: new Date().toISOString(),
    };
    this.ads[ad.id] = ad;
    this.store.record({ who: 'admin', what: 'ad saved', note: `${placement}: ${text.en}` });
    this.changed();
    return ad;
  }
  removeAd(id) {
    const a = this.ads[id]; if (!a) throw new Error('no such ad');
    delete this.ads[id];
    this.store.record({ who: 'admin', what: 'ad removed', note: `${a.placement}: ${a.text.en}` });
    this.changed();
  }
  setSettings(patch) {
    if (patch.houseFallback !== undefined) this.settings.houseFallback = !!patch.houseFallback;
    this.changed();
    return this.settings;
  }

  // why an ad is or is not on the explorer right now
  state(ad, now = Date.now()) {
    if (!ad.enabled) return 'off';
    if (ad.advertiser !== HOUSE) {
      const a = this.advertisers[ad.advertiser];
      if (!a || a.status !== 'verified') return 'advertiser_unverified';
    }
    if (ad.start && Date.parse(ad.start) > now) return 'scheduled';
    if (ad.end && Date.parse(ad.end) <= now) return 'ended';
    return 'live';
  }

  // Kaptra's own projects, shown while nobody has bought a slot
  houseAds() {
    const D = this.domain;
    const mk = (id, placement, text, cta, url) => ({ id, placement, kind: 'house', text, cta, url, image: '', weight: 1 });
    const out = [];
    for (const p of PLACEMENTS) {
      out.push(mk('house-launch-' + p, p,
        p === 'header'
          ? { en: 'Launch your token on a bonding curve: no presale; when the curve sells out, it moves to the exchange.', es: 'Lanza tu token en una curva de precios: sin preventa; cuando la curva se agota, pasa al exchange.', ru: 'Запустите свой токен на кривой цены: без предпродажи; когда кривая распродана, он переходит на биржу.' }
          : { en: 'Kaptra Launchpad: launch a token in minutes', es: 'Kaptra Launchpad: lanza un token en minutos', ru: 'Лаунчпад Kaptra: запуск токена за минуты' },
        { en: 'Launchpad', es: 'Launchpad', ru: 'Лаунчпад' }, `https://launch.${D}/`));
      out.push(mk('house-games-' + p, p,
        p === 'header'
          ? { en: 'Game currencies for indie studios: ready plugins for Godot, Unity and the web.', es: 'Monedas para juegos indie: plugins listos para Godot, Unity y la web.', ru: 'Игровые валюты для инди-студий: готовые плагины для Godot, Unity и веба.' }
          : { en: 'Your game\'s own currency on Kaptra', es: 'La moneda propia de tu juego en Kaptra', ru: 'Своя валюта для вашей игры на Kaptra' },
        { en: 'For games', es: 'Para juegos', ru: 'Для игр' }, `https://${D}/#games`));
    }
    // the newest verified tokens (never blocked or unverified ones)
    const fresh = this.tokens().filter((t) => t.status === 'verified' || t.status === 'official')
      .filter((t) => t.denom.startsWith('factory/')).sort((a, b) => String(b.added).localeCompare(String(a.added))).slice(0, 3);
    for (const t of fresh) {
      const name = `${clean(t.name, 40)} (${clean(t.symbol, 12)})`;
      for (const p of PLACEMENTS) {
        out.push(mk(`house-token-${p}-${t.denom}`, p,
          { en: `New verified token: ${name}`, es: `Nuevo token verificado: ${name}`, ru: `Новый проверенный токен: ${name}` },
          { en: 'View', es: 'Ver', ru: 'Смотреть' }, `https://block.${D}/token/${encodeURIComponent(t.denom)}`));
      }
    }
    return out;
  }

  // What the explorer fetches: only live ads, only public fields. A placement
  // with no live ad falls back to Kaptra's own projects (if that is on).
  publicAds(base) {
    if (this.cache && Date.now() - this.cache.at < PUBLIC_TTL_MS && this.cache.base === base) return this.cache.body;
    const live = Object.values(this.ads).filter((a) => this.state(a) === 'live').map((a) => ({
      id: a.id, placement: a.placement, kind: a.advertiser === HOUSE ? 'house' : 'sponsored',
      advertiser: a.advertiser === HOUSE ? 'Kaptra' : this.advertisers[a.advertiser].name,
      text: a.text, cta: a.cta, url: a.url, image: this.imageUrl(a.image, base), weight: a.weight,
    }));
    const out = [...live];
    if (this.settings.houseFallback) {
      for (const p of PLACEMENTS) if (!live.some((a) => a.placement === p)) out.push(...this.houseAds().filter((a) => a.placement === p).map((a) => ({ ...a, advertiser: 'Kaptra' })));
    }
    const body = { ads: out, updated: new Date().toISOString() };
    this.cache = { at: Date.now(), base, body };
    return body;
  }

  adminView(base) {
    return {
      ads: Object.values(this.ads).sort((a, b) => b.created.localeCompare(a.created)).map((a) => ({ ...a, imageUrl: this.imageUrl(a.image, base), state: this.state(a) })),
      advertisers: Object.values(this.advertisers).sort((a, b) => a.name.localeCompare(b.name)),
      settings: this.settings, placements: PLACEMENTS, house: this.houseAds(),
    };
  }
}
