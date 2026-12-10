// Token review for the Kaptra apps (service: review/, deploy/server-review.sh).
// A new token is checked before it is issued through Kaptra's pages; the apps
// mark verified tokens and hide the ones the team blocked. Policy: a
// rejected token is not issued through our pages and is
// hidden on our sites; the network itself stays open to everyone.
//
// The base address is cfg.review; server-apps.sh points it at the server.

export const DEFAULT_REVIEW = 'http://localhost:8093';

// what the applicant is told for each reason code of the service
export const REASONS = {
  no_website: 'Нужен сайт проекта.',
  bad_website: 'Ссылка на сайт не похожа на адрес сайта.',
  social_only: 'Нужен сайт проекта, а не ссылка на соцсеть или сокращатель.',
  site_down: 'Сайт проекта не открывается.',
  site_parked: 'Сайт проекта пока заглушка.',
  young_domain: 'Домен сайта зарегистрирован меньше 3 месяцев назад.',
  brand_name: 'Название или тикер похожи на чужой бренд или известный актив.',
  money_name: 'Название похоже на деньги государства или стейблкоин.',
  prohibited: 'Название или описание нарушают правила Kaptra.',
  duplicate: 'Такой тикер или название уже занят проверенным токеном.',
  impersonation: 'Проект выдаёт себя за другой бренд или проект.',
  prohibited_content: 'Проект нарушает правила Kaptra.',
  fake_project: 'Не удалось убедиться, что проект настоящий.',
  investment_promises: 'Проект обещает доход: такие токены мы не размещаем.',
  other: 'Заявка не прошла проверку.',
};
export const reasonText = (code) => REASONS[code] || REASONS.other;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class ReviewApi {
  constructor(base) { this.base = String(base ?? DEFAULT_REVIEW).replace(/\/$/, ''); this._list = null; this._at = 0; }
  async req(path, body) {
    const r = await fetch(this.base + '/api/review/' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Проверка токенов временно недоступна');
    return j;
  }
  // { tokens: [{denom, status, symbol, name, website, logo}], blocked: [denom] } as maps
  async list(force = false) {
    if (this._list && !force && Date.now() - this._at < 60_000) return this._list;
    try {
      const j = await this.req('tokens');
      this._list = { byDenom: new Map(j.tokens.map((t) => [t.denom, t])), blocked: new Set(j.blocked), tokens: j.tokens };
    } catch { this._list = this._list || { byDenom: new Map(), blocked: new Set(), tokens: [], offline: true }; }
    this._at = Date.now();
    return this._list;
  }
  status(owner, symbol) { return this.req(`status?owner=${encodeURIComponent(owner)}&symbol=${encodeURIComponent(symbol)}`); }
  apply(data) { return this.req('apply', data); }
  application(id) { return this.req('application/' + encodeURIComponent(id)); }
  // polls an application while it is being checked; calls back with each state
  watch(id, cb, { every = 4000, max = 60 } = {}) {
    let n = 0, stop = false;
    const tick = async () => {
      if (stop) return;
      try { const v = await this.application(id); cb(v); if (v.status !== 'checking' || ++n > max) return; } catch (e) { cb({ status: 'error', error: e.message }); return; }
      setTimeout(tick, every);
    };
    tick();
    return () => { stop = true; };
  }
}

// state of a token on Kaptra's sites: official | verified | blocked | unverified
export function stateOf(list, denom) {
  if (!list) return 'unverified';
  if (list.blocked.has(denom)) return 'blocked';
  return list.byDenom.get(denom)?.status || 'unverified';
}
export function badge(state) {
  return {
    official: '<span class="badge ok kx-verified" title="Токен команды Kaptra">✓ официальный Kaptra</span>',
    verified: '<span class="badge ok kx-verified" title="Заявка проверена командой Kaptra">✓ проверен Kaptra</span>',
    blocked: '<span class="badge bad" title="Нарушает правила Kaptra">скрыт: нарушает правила</span>',
    unverified: '<span class="badge warn" title="Kaptra не проверяла этот токен">не проверен</span>',
  }[state] || '';
}
// logo for a token card: the reviewed logo when there is one
// who made a verified token, for the catalog: 'ai' or 'human'
export const madeByOf = (list, denom) => list?.byDenom.get(denom)?.made_by || 'human';
export function madeByBadge(t) {
  if ((t?.made_by || 'human') !== 'ai') return '';
  const why = t.ai_evidence === 'agent_key' ? 'Создатель — ключ ИИ-агента в сети: владелец выдал ему бюджет'
    : t.ai_evidence === 'team' ? 'Отметила команда Kaptra' : 'Заявку подал ИИ-агент (так он заявил)';
  return `<span class="badge kx-ai" title="${esc(why)}">Made by AI</span>`;
}
export function reviewedLogo(list, denom) { return list?.byDenom.get(denom)?.logo || ''; }

// text and colour of an application state, for the issuing pages
export function statusBox(v) {
  if (!v || v.status === 'none') return { kind: 'info', html: 'Перед выпуском токен проходит проверку: название, сайт и логотип смотрят правила и ИИ. Обычно это занимает минуту. Если нужен человек, до 24 часов.' };
  if (v.status === 'error') return { kind: 'error', html: esc(v.error) };
  if (v.status === 'checking') return { kind: 'info', html: 'Проверяем заявку: смотрим сайт, возраст домена и название… Обычно до минуты.' };
  if (v.status === 'pending') return { kind: 'info', html: 'Заявку смотрит команда Kaptra. Обычно до 24 часов. Можно закрыть страницу: решение сохранится, вернитесь с тем же кошельком и тикером.' };
  if (v.status === 'approved') return { kind: 'success', html: v.official ? 'Кошелёк команды Kaptra: проверка не нужна. Можно выпускать.' : 'Проверка пройдена. Можно выпускать: после выпуска токен получит отметку «проверен Kaptra».' };
  return { kind: 'error', html: `Заявка отклонена. ${esc(reasonText(v.reason))} Исправьте и отправьте заново.` };
}

// any picture -> square PNG data URL, at most 256 px: small enough for the
// service and never an SVG
export async function logoData(file) {
  if (!file) return '';
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error('Логотип: PNG, JPEG, WebP или GIF');
  if (file.size > 5 * 1024 * 1024) throw new Error('Логотип: не больше 5 МБ');
  const bmp = await createImageBitmap(file);
  const side = Math.min(256, Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = c.height = side;
  const ctx = c.getContext('2d');
  const k = side / Math.max(bmp.width, bmp.height);
  ctx.drawImage(bmp, (side - bmp.width * k) / 2, (side - bmp.height * k) / 2, bmp.width * k, bmp.height * k);
  return c.toDataURL('image/png');
}
