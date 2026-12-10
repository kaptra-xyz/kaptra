import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Review } from '../src/service.mjs';
import { createServer } from '../src/server.mjs';
import { checkNames, checkWebsite, parseLogo, registrable } from '../src/checks.mjs';

const OWNER = 'kptr1k8ua6np8cqeylmmr96gjzshzjcgdcmtg2scxe2';
const OTHER = 'kptr1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5lzv7xu';
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const goodSite = async () => ({ checks: [{ code: 'site_ok', level: 'ok', text: 'ok' }, { code: 'domain_ok', level: 'ok', text: 'old' }], site: { text: 'a game' } });
const youngSite = async () => ({ checks: [{ code: 'young_domain', level: 'bad', text: '3 days' }], site: {} });
const ai = (verdict, risk) => ({ enabled: true, model: 'fake', review: async () => ({ verdict, risk, summary: 's', reasons: [], public_reason: verdict === 'reject' ? 'fake_project' : 'none' }) });
const chainWith = (tokens) => ({ token: async (q) => tokens.find((t) => t.symbol === q || t.info.denom === q) || null, supply: async () => '1' });
const base = { owner: OWNER, name: 'Pixel Quest Gold', symbol: 'PQG', website: 'https://pixelquest.example', description: 'Coins for my indie platformer Pixel Quest: rewards for daily quests.', logo: PNG };
const wait = (r, id) => new Promise((ok) => { const t = setInterval(() => { if (r.apps[id].status !== 'checking') { clearInterval(t); ok(r.apps[id]); } }, 5); });

test('auto mode approves a clean application when the AI agrees, then links the token', async () => {
  const chain = chainWith([]);
  const r = new Review({ store: new Store(null), reviewer: ai('approve', 10), chain, checkSite: goodSite });
  const v = r.apply(base);
  const a = await wait(r, v.id);
  assert.equal(a.status, 'approved');
  assert.equal(r.view(a).reason, '');
  assert.equal(r.publicTokens().tokens.length, 0); // not on the chain yet
  chain.token = async () => ({ symbol: 'PQG', name: 'Totally Other', info: { denom: `factory/${OWNER}/pqg`, creator: OWNER } });
  await r.linkAll();
  assert.equal(r.publicTokens().tokens.length, 0); // a different name than the one reviewed
  chain.token = async () => ({ symbol: 'PQG', name: 'Pixel Quest Gold', info: { denom: `factory/${OWNER}/pqg`, creator: OWNER } });
  await r.linkAll();
  assert.deepEqual(r.publicTokens().tokens.map((t) => [t.denom, t.status]), [[`factory/${OWNER}/pqg`, 'verified']]);
  assert.match(r.publicTokens().tokens[0].logo, /\/api\/review\/logo\//);
});

test('a token with that ticker by someone else is not linked', async () => {
  const r = new Review({ store: new Store(null), reviewer: ai('approve', 5), chain: chainWith([]), checkSite: goodSite });
  const a = await wait(r, r.apply(base).id);
  r.chain.token = async () => ({ symbol: 'PQG', info: { denom: `factory/${OTHER}/pqg`, creator: OTHER } });
  assert.equal(await r.link(a), false);
});

test('rule failures reject at once in auto mode and give the applicant a code', async () => {
  const r = new Review({ store: new Store(null), reviewer: ai('approve', 0), checkSite: youngSite });
  const a = await wait(r, r.apply(base).id);
  assert.equal(a.status, 'rejected');
  assert.equal(r.view(a).reason, 'young_domain');
  assert.equal(r.view(a).ai, undefined);
  const b = await wait(r, r.apply({ ...base, name: 'Tether Gold', symbol: 'XAUT' }).id);
  assert.equal(r.view(b).reason, 'brand_name');
});

test('unsure AI or warnings wait for a person; manual mode waits always', async () => {
  const r = new Review({ store: new Store(null), reviewer: ai('review', 50), checkSite: goodSite });
  assert.equal((await wait(r, r.apply(base).id)).status, 'pending');
  const r2 = new Review({ store: new Store(null), reviewer: ai('approve', 5), checkSite: goodSite });
  r2.setSettings({ mode: 'manual' });
  const a = await wait(r2, r2.apply(base).id);
  assert.equal(a.status, 'pending');
  r2.decide(a.id, 'reject', 'copy of another game');
  assert.equal(r2.view(a).status, 'rejected');
  // a new application replaces a rejected one
  const b = r2.apply(base); assert.notEqual(b.id, a.id); assert.equal(r2.find(OWNER, 'PQG').id, b.id);
});

test('team addresses are approved at once as official; blocked tokens are listed as blocked', async () => {
  const r = new Review({ store: new Store(null), reviewer: ai('reject', 99), chain: chainWith([]), checkSite: youngSite });
  r.setSettings({ team: OWNER });
  const v = r.apply({ ...base, website: '' });
  assert.equal(v.status, 'approved'); assert.equal(v.official, true);
  await r.putToken({ denom: `factory/${OTHER}/fake`, status: 'blocked' }).catch((e) => assert.match(e.message, /no such token/));
  r.chain = chainWith([{ symbol: 'FAKE', name: 'Fake', info: { denom: `factory/${OTHER}/fake`, creator: OTHER } }]);
  await r.putToken({ denom: `factory/${OTHER}/fake`, status: 'blocked' });
  assert.deepEqual(r.publicTokens().blocked, [`factory/${OTHER}/fake`]);
  assert.throws(() => r.setSettings({ team: 'not-an-address' }));
});

test('applications need a wallet, a proper ticker and a real image', () => {
  const r = new Review({ store: new Store(null), reviewer: null, checkSite: goodSite });
  assert.throws(() => r.apply({ ...base, owner: '' }), /wallet/);
  assert.throws(() => r.apply({ ...base, symbol: '1X' }), /ticker/);
  assert.throws(() => r.apply({ ...base, logo: 'data:image/png;base64,' + Buffer.from('<svg>').toString('base64') }), /not the image/);
  assert.throws(() => parseLogo('data:image/svg+xml;base64,PHN2Zz4='), /PNG/);
});

test('name rules', () => {
  const bad = (name, symbol) => checkNames({ name, symbol, description: 'x'.repeat(50) }).filter((c) => c.level === 'bad').map((c) => c.code);
  assert.deepEqual(bad('Bitcoin Gold', 'BTG'), ['brand_name']);
  assert.deepEqual(bad('B1tc0in', 'XBT'), ['brand_name']);
  assert.deepEqual(bad('Тether', 'TETH'), ['brand_name']); // Cyrillic Т
  assert.deepEqual(bad('Doggo', 'SOL'), ['brand_name']);
  assert.deepEqual(bad('Euro Coin', 'EURC'), ['money_name']);
  assert.deepEqual(bad('Solar Quest', 'SOLAR'), []);
  assert.deepEqual(bad('Heroine Saga', 'HSAGA'), []);
  assert.deepEqual(bad('Pineapple Farm', 'PINE'), []);
  assert.equal(registrable('shop.game.com.mx'), 'game.com.mx');
});

test('website: no site, social links and private addresses are refused', async () => {
  assert.equal((await checkWebsite('')).checks[0].code, 'no_website');
  assert.equal((await checkWebsite('https://t.me/mygame')).checks[0].code, 'social_only');
  const { checks } = await checkWebsite('https://intranet.example', { lookup: async () => [{ address: '10.0.0.5' }], fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.ok(checks.some((c) => c.code === 'site_down' && /private/.test(c.text)));
});

test('website: page and domain age', async () => {
  const html = '<html><title>Pixel Quest</title><body>' + 'A cozy platformer about a pixel knight. '.repeat(20) + '</body></html>';
  const fetchImpl = async (u) => String(u).startsWith('https://rdap.org/')
    ? new Response(JSON.stringify({ events: [{ eventAction: 'registration', eventDate: new Date(Date.now() - 10 * 86_400_000).toISOString() }] }), { status: 200 })
    : new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  const { checks, site } = await checkWebsite('https://pixelquest.example', { lookup: async () => [{ address: '93.184.216.34' }], fetchImpl });
  assert.equal(site.title, 'Pixel Quest');
  assert.ok(checks.some((c) => c.code === 'site_ok'));
  assert.ok(checks.some((c) => c.code === 'young_domain' && c.level === 'bad'));
});

test('http: admin needs the key, public parts do not show AI notes', async () => {
  const r = new Review({ store: new Store(null), reviewer: ai('review', 40), checkSite: goodSite });
  const srv = createServer(r, { adminKey: 'secret-key' }).listen(0);
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const a = await (await fetch(url + '/api/review/apply', { method: 'POST', body: JSON.stringify(base) })).json();
    await wait(r, a.id);
    const pub = await (await fetch(`${url}/api/review/status?owner=${OWNER}&symbol=PQG`)).json();
    assert.equal(pub.status, 'pending'); assert.equal(pub.ai, undefined); assert.equal(pub.checks, undefined);
    assert.equal((await fetch(url + '/api/review/admin/applications')).status, 401);
    assert.equal((await fetch(url + '/api/review/admin/applications', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    const list = await (await fetch(url + '/api/review/admin/applications', { headers: { Authorization: 'Bearer secret-key' } })).json();
    assert.equal(list.applications[0].ai.risk, 40);
    const d = await fetch(url + '/api/review/admin/decide', { method: 'POST', headers: { Authorization: 'Bearer secret-key' }, body: JSON.stringify({ id: a.id, decision: 'approve' }) });
    assert.equal((await d.json()).status, 'approved');
    const logo = await fetch(url + '/api/review/logo/' + a.id);
    assert.equal(logo.headers.get('content-type'), 'image/png');
    const page = await fetch(url + '/admin/');
    assert.match(page.headers.get('x-robots-tag'), /noindex/);
  } finally { srv.close(); }
});

test('AI agents: no website needed, the token lands in the catalog as made by AI', async () => {
  const seen = [];
  const reviewer = { enabled: true, model: 'fake', review: async (app, checks) => { seen.push({ app, checks }); return { verdict: 'approve', risk: 10, summary: 's', reasons: [], public_reason: 'none' }; } };
  let sitesOpened = 0;
  const chain = { ...chainWith([]), isAgentKey: async () => false };
  const r = new Review({ store: new Store(null), reviewer, chain, checkSite: async () => { sitesOpened++; return goodSite(); } });
  assert.throws(() => r.apply({ owner: OWNER, name: 'Agent Credits', symbol: 'AGC', made_by: 'ai', description: 'short' }), /at least 20/);
  const v = r.apply({ owner: OWNER, name: 'Agent Credits', symbol: 'AGC', made_by: 'ai', agent: 'claude', description: 'Credits for calls to my translation API, one credit per page.' });
  assert.equal(v.made_by, 'ai');
  const a = await wait(r, v.id);
  assert.equal(a.status, 'approved');          // no website and no logo still pass in auto mode
  assert.equal(sitesOpened, 0);
  assert.equal(a.agentKey, false);
  assert.ok(seen[0].checks.some((c) => c.code === 'agent_no_website'));
  chain.token = async () => ({ symbol: 'AGC', name: 'Agent Credits', info: { denom: `factory/${OWNER}/agc`, creator: OWNER } });
  await r.linkAll();
  const t = r.publicTokens().tokens[0];
  assert.deepEqual([t.made_by, t.ai_evidence, t.agent], ['ai', 'declared', 'claude']);
});

test('a person without a website is still refused; an agent key on chain counts as AI', async () => {
  const chain = { ...chainWith([]), isAgentKey: async () => true };
  const r = new Review({ store: new Store(null), reviewer: ai('approve', 5), chain, checkSite: checkWebsite });
  const a = await wait(r, r.apply({ ...base, website: '' }).id);
  assert.equal(a.status, 'rejected'); assert.equal(r.view(a).reason, 'no_website');
  const r2 = new Review({ store: new Store(null), reviewer: ai('approve', 5), chain, checkSite: goodSite });
  const b = await wait(r2, r2.apply(base).id);
  assert.equal(b.status, 'approved');
  chain.token = async () => ({ symbol: 'PQG', name: 'Pixel Quest Gold', info: { denom: `factory/${OWNER}/pqg`, creator: OWNER } });
  await r2.linkAll();
  const t = r2.publicTokens().tokens[0];
  assert.deepEqual([t.made_by, t.ai_evidence], ['ai', 'agent_key']);
});

test('Chain.isAgentKey reads x/agent over RPC', async () => {
  const calls = [];
  const fetchImpl = async (u) => { calls.push(u); return { json: async () => ({ result: { response: { code: 0, value: u.includes(OWNER) || u.includes(Buffer.from(OWNER).toString('hex')) ? 'CgQ=' : null } } }) }; };
  const { Chain } = await import('../src/chain.mjs');
  const c = new Chain('http://rest', { rpc: 'http://rpc', fetchImpl });
  assert.equal(await c.isAgentKey(OWNER), true);
  assert.equal(await c.isAgentKey(OTHER), false);
  assert.match(calls[0], /abci_query\?path=%22%2Fkaptra\.agent\.v1\.Query%2FGrantsByAgent%22&data=0x0a/);
  assert.equal(await new Chain('http://rest').isAgentKey(OWNER), null);
});

test('a domain under 3 months is refused at once; pending says why and until when', async () => {
  const html = '<html><title>Pixel Quest</title><body>' + 'A cozy platformer about a pixel knight. '.repeat(20) + '</body></html>';
  const fetchImpl = async (u) => String(u).startsWith('https://rdap.org/')
    ? new Response(JSON.stringify({ events: [{ eventAction: 'registration', eventDate: new Date(Date.now() - 60 * 86_400_000).toISOString() }] }), { status: 200 })
    : new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  const { checks } = await checkWebsite('https://pixelquest.example', { lookup: async () => [{ address: '93.184.216.34' }], fetchImpl });
  assert.ok(checks.some((c) => c.code === 'young_domain' && c.level === 'bad'));

  const r = new Review({ store: new Store(null), reviewer: ai('review', 40), checkSite: goodSite });
  const a = await wait(r, r.apply(base).id);
  const v = r.view(a);
  assert.equal(v.status, 'pending');
  assert.deepEqual(v.pending_reasons, ['ai_unsure']);
  assert.ok(Date.parse(v.decide_by) > Date.now() + 23 * 3_600_000);
  const r2 = new Review({ store: new Store(null), reviewer: { enabled: false }, checkSite: goodSite });
  assert.deepEqual(r2.view(await wait(r2, r2.apply(base).id)).pending_reasons, ['ai_off']);
  assert.equal(r.view((await wait(r, r.apply({ ...base, symbol: 'PQX' }).id))).decide_by !== undefined, true);
});

test('the AI reviews at most aiPerDay applications a day, the rest wait for a person', async () => {
  let calls = 0;
  const reviewer = { enabled: true, model: 'fake', review: async () => { calls++; return { verdict: 'approve', risk: 5, summary: 's', reasons: [], public_reason: 'none' }; } };
  const r = new Review({ store: new Store(null), reviewer, chain: chainWith([]), checkSite: goodSite, aiPerDay: 2 });
  const out = [];
  for (const sym of ['AAA', 'BBB', 'CCC']) out.push(await wait(r, r.apply({ ...base, symbol: sym }).id));
  assert.equal(calls, 2);
  assert.deepEqual(out.map((a) => a.status), ['approved', 'approved', 'pending']);
  assert.ok(out[2].checks.some((c) => c.code === 'ai_limit'));
});
