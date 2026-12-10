// Token review: applications, automatic decisions, the team's decisions and
// the list of tokens the Kaptra websites show as verified.
//
// Policy: a rejected token is not issued
// through Kaptra's pages and is hidden on Kaptra's sites; the network itself
// stays open (anyone can still create a token with the command line, it just
// never gets the "verified" mark).
import { checkNames, checkWebsite, parseLogo, fold } from './checks.mjs';

const STATUSES = ['checking', 'pending', 'approved', 'rejected'];
const KINDS = ['token', 'launch'];
// who made the token, as the catalog shows it: "ai" or "human". An AI agent
// says so when it applies (made_by: "ai"); a creator whose address is an agent
// key on the chain (x/agent: an owner gave it a budget) is counted as AI too.
export const MADE_BY = ['ai', 'human'];
// what the applicant is told, by code; the apps translate these
const PUBLIC_CODES = new Set(['no_website', 'bad_website', 'social_only', 'site_down', 'site_parked', 'young_domain', 'brand_name', 'money_name',
  'prohibited', 'duplicate', 'no_description', 'impersonation', 'prohibited_content', 'fake_project', 'investment_promises', 'other']);

// why an application waits for a person, as the applicant is told (never the AI's notes)
const PENDING_CODES = new Set(['manual_mode', 'ai_limit', 'ai_unsure', 'ai_off', 'ai_error', 'young_domain', 'no_logo', 'free_hosting', 'no_https', 'site_check', 'chain_unknown']);
export const DECIDE_WITHIN_HOURS = 24;

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
export const isKaptraAddress = (a) => typeof a === 'string' && /^kptr1[02-9ac-hj-np-z]{38,58}$/.test(a);

export class Review {
  // aiPerDay: at most this many AI reviews in 24 hours. The owner address of an
  // application is not signed, so anyone can send many applications from many
  // addresses; past the limit the rules still run and the rest waits for a person,
  // and the AI bill stays bounded.
  constructor({ store, reviewer, chain = null, checkSite = checkWebsite, publicUrl = '', aiPerDay = 100 }) {
    this.store = store; this.reviewer = reviewer; this.chain = chain; this.checkSite = checkSite; this.publicUrl = publicUrl.replace(/\/$/, '');
    this.running = new Set();
    this.aiPerDay = aiPerDay; this.aiCalls = [];
  }
  aiBudgetLeft() {
    const day = Date.now() - 86_400_000;
    this.aiCalls = this.aiCalls.filter((t) => t > day);
    return this.aiCalls.length < this.aiPerDay;
  }
  get apps() { return this.store.data.applications; }
  get tokens() { return this.store.data.tokens; }
  logoUrl(id) { return id ? `${this.publicUrl}/api/review/logo/${id}` : ''; }

  // ------------------------------------------------------------ applications
  apply(input) {
    const owner = clean(input.owner, 100);
    if (!isKaptraAddress(owner)) throw new Error('connect a Kaptra wallet first (owner address)');
    const kind = KINDS.includes(input.kind) ? input.kind : 'token';
    const name = clean(input.name, 64);
    const symbol = clean(input.symbol, 12).toUpperCase();
    if (!name) throw new Error('name is required');
    if (!/^[A-Z][A-Z0-9]{1,11}$/.test(symbol)) throw new Error('ticker: 2-12 latin letters and digits, starting with a letter');
    const madeBy = (input.made_by ?? input.madeBy) === 'ai' ? 'ai' : 'human';
    const description = clean(input.description, 1000);
    // an agent's token often has no website: then the description is what gets judged
    if (madeBy === 'ai' && description.length < 20) throw new Error('description: at least 20 characters on what the token is for (required for AI agents)');
    let website = clean(input.website, 256);
    if (website && !/^https?:\/\//i.test(website)) website = 'https://' + website;
    const app = {
      id: this.store.newId(), kind, owner, name, symbol, website,
      description, contact: clean(input.contact, 200), madeBy, agent: madeBy === 'ai' ? clean(input.agent, 100) : '',
      status: 'checking', created: new Date().toISOString(), checks: [], ai: null, logo: '',
    };
    const logo = input.logo ? parseLogo(input.logo) : null; // throws on a bad file
    // one open application per owner and ticker: a new one replaces it
    const prev = this.find(owner, symbol);
    if (prev?.status === 'approved' && (prev.denom || (fold(prev.name) === fold(name) && prev.website === website))) return this.view(prev);
    if (prev && prev.status === 'checking') throw new Error('this application is being checked right now');
    const day = Date.now() - 86_400_000;
    if (Object.values(this.apps).filter((a) => a.owner === owner && Date.parse(a.created) > day).length >= 5) throw new Error('at most 5 applications a day from one address');
    if (logo) { app.logo = app.id; this.store.putLogo(app.id, logo); }
    const team = this.store.settings.team.includes(owner);
    if (team) {
      Object.assign(app, { status: 'approved', official: true, decidedBy: 'team', decided: app.created,
        checks: [{ code: 'team', level: 'ok', text: 'Адрес команды Kaptra: одобрено без проверки' }] });
    }
    if (prev) prev.replacedBy = app.id;
    this.apps[app.id] = app;
    this.store.record({ app: app.id, who: team ? 'team' : 'applicant', what: 'applied', symbol });
    this.store.save();
    if (!team) this.run(app.id);
    return this.view(app);
  }

  find(owner, symbol) {
    const s = String(symbol || '').toUpperCase();
    return Object.values(this.apps).filter((a) => a.owner === owner && a.symbol === s && !a.replacedBy)
      .sort((a, b) => b.created.localeCompare(a.created))[0] || null;
  }

  // the rule checks, then the AI, then (auto mode) a decision
  async run(id) {
    const app = this.apps[id];
    if (!app || this.running.has(id)) return;
    this.running.add(id);
    try {
      app.status = 'checking'; app.ai = null;
      const listed = Object.values(this.tokens).filter((t) => t.status !== 'blocked' && t.app !== id);
      const checks = checkNames(app, { listed });
      if (this.chain) {
        try {
          const t = await this.chain.token(app.symbol);
          if (t && t.info?.creator !== app.owner) checks.push({ code: 'duplicate', level: 'bad', text: `Тикер ${app.symbol} в сети уже занят чужим токеном ${t.info?.denom}` });
        } catch (e) { checks.push({ code: 'chain_unknown', level: 'warn', text: 'Не удалось спросить сеть о тикере: ' + e.message }); }
      }
      if (this.chain?.isAgentKey) app.agentKey = await this.chain.isAgentKey(app.owner);
      const noSiteOk = app.madeBy === 'ai' && !app.website;
      const { checks: siteChecks, site } = noSiteOk
        ? { checks: [{ code: 'agent_no_website', level: 'ok', text: 'Токен ИИ-агента без сайта: для агентов сайт не обязателен, судим по названию, тикеру и описанию' }], site: { url: '' } }
        : await this.checkSite(app.website);
      checks.push(...siteChecks);
      app.checks = checks; app.site = { ...site, text: undefined };
      if (!app.logo) checks.push({ code: 'no_logo', level: app.madeBy === 'ai' ? 'ok' : 'warn', text: 'Логотип не загружен' });
      // a clear rule failure in auto mode is rejected anyway: no need to pay for the AI (a person can press "check again")
      const ruleReject = this.store.settings.mode === 'auto' && checks.some((c) => c.level === 'bad');
      if (this.reviewer?.enabled && !ruleReject && !this.aiBudgetLeft()) {
        checks.push({ code: 'ai_limit', level: 'warn', text: `Дневной лимит проверок ИИ (${this.aiPerDay}) исчерпан: заявку решает человек` });
      } else if (this.reviewer?.enabled && !ruleReject) {
        this.aiCalls.push(Date.now());
        try { app.ai = await this.reviewer.review(app, checks, site, app.logo ? this.store.getLogo(app.logo) : null); }
        catch (e) { app.ai = { error: e.message }; }
      }
      app.checked = new Date().toISOString();
      this.decideAuto(app);
    } catch (e) {
      app.status = 'pending'; app.error = e.message;
    } finally {
      this.running.delete(id);
      this.store.save();
    }
  }

  decideAuto(app) {
    const s = this.store.settings;
    const bad = app.checks.filter((c) => c.level === 'bad');
    const warn = app.checks.filter((c) => c.level === 'warn');
    const ai = app.ai && !app.ai.error ? app.ai : null;
    app.status = 'pending';
    app.waitReasons = this.waitReasons(app, s, ai, warn);
    if (s.mode !== 'auto') return;
    if (bad.length) return this.set(app, 'rejected', 'auto', bad.map((c) => c.text).join('; '), bad[0].code);
    if (ai && (ai.verdict === 'reject' || ai.risk >= s.rejectAbove)) return this.set(app, 'rejected', 'auto', ai.summary, ai.public_reason);
    if (ai && ai.verdict === 'approve' && ai.risk <= s.approveBelow && !warn.length) return this.set(app, 'approved', 'auto', ai.summary);
    // the rest waits for a person
  }

  waitReasons(app, s, ai, warn) {
    const out = [];
    if (s.mode !== 'auto') out.push('manual_mode');
    if (!this.reviewer?.enabled) out.push('ai_off');
    else if (app.ai?.error) out.push('ai_error');
    else if (ai && !(ai.verdict === 'approve' && ai.risk <= s.approveBelow)) out.push('ai_unsure');
    for (const c of warn) out.push(PENDING_CODES.has(c.code) ? c.code : 'site_check');
    return [...new Set(out)];
  }

  set(app, status, who, note = '', reason = '') {
    if (!STATUSES.includes(status)) throw new Error('bad status');
    app.status = status; app.decidedBy = who; app.decided = new Date().toISOString(); app.note = clean(note, 2000);
    app.reason = status === 'rejected' ? (PUBLIC_CODES.has(reason) ? reason : 'other') : '';
    if (status !== 'approved' && app.denom && this.tokens[app.denom]?.app === app.id) delete this.tokens[app.denom];
    this.store.record({ app: app.id, who, what: status, symbol: app.symbol, note: app.note });
  }

  // what the applicant may see: status and a reason code, never the AI's notes
  view(app) {
    return { id: app.id, kind: app.kind, owner: app.owner, symbol: app.symbol, name: app.name, status: app.status, made_by: app.madeBy || 'human',
      reason: app.status === 'rejected' ? app.reason || 'other' : '', denom: app.denom || '', official: !!app.official, created: app.created,
      ...(app.status === 'pending' ? {
        waiting_for: 'a person on the Kaptra team',
        pending_reasons: app.waitReasons || [],
        decide_by: new Date(Date.parse(app.checked || app.created) + DECIDE_WITHIN_HOURS * 3_600_000).toISOString(),
      } : {}) };
  }

  // ------------------------------------------------------------ the team
  decide(id, decision, note = '', who = 'admin') {
    const app = this.apps[id];
    if (!app) throw new Error('no such application');
    if (!['approve', 'reject'].includes(decision)) throw new Error('decision: approve or reject');
    this.set(app, decision === 'approve' ? 'approved' : 'rejected', who, note, decision === 'reject' ? (app.ai?.public_reason || app.checks.find((c) => c.level === 'bad')?.code || 'other') : '');
    this.store.save();
    if (decision === 'approve') this.link(app).catch(() => {});
    return app;
  }

  async recheck(id) {
    const app = this.apps[id];
    if (!app) throw new Error('no such application');
    app.decidedBy = ''; app.note = '';
    await this.run(id);
    return app;
  }

  setSettings(patch) {
    const s = this.store.settings;
    if (patch.mode !== undefined) { if (!['auto', 'manual'].includes(patch.mode)) throw new Error('mode: auto or manual'); s.mode = patch.mode; }
    for (const k of ['approveBelow', 'rejectAbove']) if (patch[k] !== undefined) {
      const v = Number(patch[k]); if (!Number.isInteger(v) || v < 0 || v > 100) throw new Error(k + ': 0-100'); s[k] = v;
    }
    if (s.approveBelow >= s.rejectAbove) throw new Error('approveBelow must be lower than rejectAbove');
    if (patch.team !== undefined) {
      const list = [...new Set((Array.isArray(patch.team) ? patch.team : String(patch.team).split(/[\s,]+/)).map((a) => a.trim()).filter(Boolean))];
      const badOne = list.find((a) => !isKaptraAddress(a)); if (badOne) throw new Error('not a Kaptra address: ' + badOne);
      s.team = list;
    }
    this.store.record({ who: 'admin', what: 'settings', note: JSON.stringify({ mode: s.mode, approveBelow: s.approveBelow, rejectAbove: s.rejectAbove, team: s.team.length }) });
    this.store.save();
    return s;
  }

  // A token the team adds by hand: its own (official, no review), one it has
  // checked another way (verified), or one to hide on the sites (blocked).
  async putToken(input) {
    const denom = clean(input.denom, 200);
    if (!/^(factory\/kptr1[0-9a-z]+\/[A-Za-z0-9.]{3,44}|ibc\/[0-9A-F]{64}|u[a-z]{2,15})$/.test(denom)) throw new Error('denom: factory/kptr1.../name, ibc/HASH or a base coin such as ukptr');
    const status = ['official', 'verified', 'blocked'].includes(input.status) ? input.status : 'official';
    const madeBy = MADE_BY.includes(input.madeBy ?? input.made_by) ? (input.madeBy ?? input.made_by) : (this.tokens[denom]?.madeBy || 'human');
    let onchain = null;
    if (this.chain) {
      if (denom.startsWith('factory/')) { onchain = await this.chain.token(denom); if (!onchain) throw new Error('there is no such token on the chain'); }
      else if ((await this.chain.supply(denom)) === '0' && status !== 'blocked') throw new Error('there is no such coin on the chain');
    }
    let logo = this.tokens[denom]?.logo || '';
    if (input.logo) { logo = this.store.newId(); this.store.putLogo(logo, parseLogo(input.logo)); }
    this.tokens[denom] = {
      denom, status,
      symbol: clean(input.symbol, 12).toUpperCase() || onchain?.symbol || denom.split('/').pop().toUpperCase(),
      name: clean(input.name, 64) || onchain?.name || '', website: clean(input.website, 256), description: clean(input.description, 1000),
      logo, note: clean(input.note, 500), app: '', added: new Date().toISOString(), by: 'admin', madeBy, aiEvidence: madeBy === 'ai' ? 'team' : '',
    };
    this.store.record({ who: 'admin', what: 'token ' + status, symbol: this.tokens[denom].symbol, note: denom });
    this.store.save();
    return this.tokens[denom];
  }
  removeToken(denom) {
    if (!this.tokens[denom]) throw new Error('not in the list');
    const t = this.tokens[denom]; delete this.tokens[denom];
    this.store.record({ who: 'admin', what: 'token removed', symbol: t.symbol, note: denom });
    this.store.save();
  }

  // ------------------------------------------------------------ the chain
  // An approved application becomes a verified token as soon as a token with
  // that ticker, created by the applicant's address, appears on the chain.
  async link(app) {
    if (!this.chain || app.status !== 'approved' || app.denom) return false;
    const t = await this.chain.token(app.symbol);
    if (!t || t.info?.creator !== app.owner) return false;
    const denom = t.info.denom;
    if (this.tokens[denom]?.status === 'blocked') return false;
    // the token must be what was reviewed: same name (a reviewed ticker must not carry another project)
    if (fold(t.name) !== fold(app.name)) {
      if (app.mismatch !== denom) { app.mismatch = denom; this.store.record({ app: app.id, who: 'robot', what: 'name differs', symbol: app.symbol, note: `${denom}: «${t.name}»` }); this.store.save(); }
      return false;
    }
    app.denom = denom;
    const key = this.chain.isAgentKey ? await this.chain.isAgentKey(app.owner) : null;
    if (key !== null) app.agentKey = key;
    const ai = app.madeBy === 'ai' || app.agentKey === true;
    this.tokens[denom] = {
      madeBy: ai ? 'ai' : 'human', aiEvidence: ai ? (app.agentKey ? 'agent_key' : 'declared') : '', agent: app.agent || '',
      denom, status: app.official ? 'official' : 'verified', symbol: app.symbol, name: app.name, website: app.website,
      description: app.description, logo: app.logo, app: app.id, added: new Date().toISOString(), by: app.decidedBy || 'auto',
    };
    this.store.record({ app: app.id, who: 'robot', what: 'linked', symbol: app.symbol, note: denom });
    this.store.save();
    return true;
  }
  async linkAll() {
    const week = Date.now() - 30 * 86_400_000;
    for (const app of Object.values(this.apps)) {
      if (app.status === 'approved' && !app.denom && Date.parse(app.decided || app.created) > week) {
        try { await this.link(app); } catch { /* the node may be restarting */ }
      }
    }
  }

  // ------------------------------------------------------------ public list
  publicTokens() {
    const out = []; const blocked = [];
    for (const t of Object.values(this.tokens)) {
      if (t.status === 'blocked') { blocked.push(t.denom); continue; }
      out.push({ denom: t.denom, status: t.status, symbol: t.symbol, name: t.name, website: t.website, description: t.description, logo: this.logoUrl(t.logo),
        made_by: t.madeBy || 'human', ai_evidence: t.aiEvidence || '', agent: t.agent || '', added: t.added || '' });
    }
    return { tokens: out.sort((a, b) => a.symbol.localeCompare(b.symbol)), blocked };
  }

  adminList({ status = '' } = {}) {
    return Object.values(this.apps).filter((a) => !status || a.status === status)
      .sort((a, b) => b.created.localeCompare(a.created)).slice(0, 500)
      .map((a) => ({ ...a, logoUrl: this.logoUrl(a.logo) }));
  }
}
