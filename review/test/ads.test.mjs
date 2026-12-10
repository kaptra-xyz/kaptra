import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Review } from '../src/service.mjs';
import { Ads } from '../src/ads.mjs';
import { createServer } from '../src/server.mjs';

const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const goodSite = async () => ({ checks: [{ code: 'site_ok', level: 'ok', text: 'ok' }] });
const youngSite = async () => ({ checks: [{ code: 'young_domain', level: 'bad', text: '3 days' }] });
const mk = (opts = {}) => new Ads(new Store(null), { checkSite: goodSite, site: 'https://kaptra.xyz', ...opts });
const ad = (o = {}) => ({ placement: 'header', text: { en: 'Play Pixel Quest', ru: 'Играйте в Pixel Quest' }, cta: { en: 'Play' }, url: 'https://pixelquest.example/play', ...o });

test('with no ads the slots show Kaptra\'s own projects', () => {
  const tokens = [{ denom: 'factory/kptr1x/pqg', status: 'verified', symbol: 'PQG', name: 'Pixel Quest Gold', added: '2026-12-09' },
    { denom: 'factory/kptr1x/bad', status: 'blocked', symbol: 'BAD', name: 'Bad', added: '2026-12-10' }];
  const a = mk({ tokens: () => tokens });
  const { ads } = a.publicAds('https://tokens.kaptra.xyz');
  assert.ok(ads.every((x) => x.kind === 'house'));
  for (const p of ['header', 'search']) assert.ok(ads.some((x) => x.placement === p));
  assert.ok(ads.some((x) => x.url === 'https://launch.kaptra.xyz/'));
  assert.ok(ads.some((x) => x.url.includes(encodeURIComponent('factory/kptr1x/pqg'))));
  assert.ok(!ads.some((x) => x.url.includes('bad'))); // a hidden token is never advertised
  a.setSettings({ houseFallback: false });
  assert.equal(a.publicAds('b').ads.length, 0);
});

test('a paid ad is shown only once its advertiser is verified, and only to its own site', async () => {
  const a = mk();
  const adv = await a.putAdvertiser({ name: 'Pixel Quest Studio', website: 'https://pixelquest.example' });
  assert.equal(adv.status, 'pending');
  assert.throws(() => a.putAd(ad({ advertiser: adv.id, url: 'https://other.example/' })), /advertiser's site/);
  const x = a.putAd(ad({ advertiser: adv.id, image: PNG }));
  assert.equal(a.state(x), 'advertiser_unverified');
  assert.ok(!a.publicAds('b1').ads.some((y) => y.id === x.id));
  a.decideAdvertiser(adv.id, 'verify');
  const live = a.publicAds('b2').ads.filter((y) => y.placement === 'header');
  assert.deepEqual(live.map((y) => [y.id, y.kind, y.advertiser]), [[x.id, 'sponsored', 'Pixel Quest Studio']]); // house ads step aside
  assert.match(live[0].image, /^b2\/api\/review\/ad-image\//);
  assert.ok(a.publicAds('b3').ads.some((y) => y.placement === 'search' && y.kind === 'house'));
  assert.throws(() => a.removeAdvertiser(adv.id), /ads first/);
});

test('an advertiser whose site fails the check cannot be verified', async () => {
  const a = mk({ checkSite: youngSite });
  const adv = await a.putAdvertiser({ name: 'New Coin', website: 'https://newcoin.example' });
  assert.throws(() => a.decideAdvertiser(adv.id, 'verify'), /website check failed/);
});

test('ad text: no promises of profit, no forbidden words, https only, dates', () => {
  const a = mk();
  assert.throws(() => a.putAd(ad({ text: { en: 'Guaranteed 100x returns' } })), /дохода/);
  assert.throws(() => a.putAd(ad({ url: 'http://pixelquest.example' })), /https/);
  assert.throws(() => a.putAd(ad({ url: 'javascript:alert(1)' })), /https/);
  assert.throws(() => a.putAd(ad({ text: { ru: 'только русский' } })), /English/);
  assert.throws(() => a.putAd(ad({ placement: 'search', image: PNG })), /header/);
  const later = a.putAd(ad({ start: '2099-01-01' }));
  assert.equal(a.state(later), 'scheduled');
  const over = a.putAd(ad({ start: '2020-01-01', end: '2020-02-01' }));
  assert.equal(a.state(over), 'ended');
  const off = a.putAd(ad({ enabled: false }));
  assert.equal(a.state(off), 'off');
  const x = a.putAd(ad({ text: { en: 'Pixel <b>Quest</b>' } }));
  assert.equal(x.text.en, 'Pixel b Quest /b');
});

test('the public endpoint serves ads with CORS; admin routes need the key', async () => {
  const store = new Store(null);
  const review = new Review({ store, reviewer: { enabled: false }, publicUrl: 'https://tokens.kaptra.xyz' });
  review.ads = new Ads(store, { checkSite: goodSite });
  const srv = createServer(review, { adminKey: 'k' }).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await fetch(base + '/api/review/ads');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.ok((await r.json()).ads.length > 0);
    assert.equal((await fetch(base + '/api/review/admin/ads')).status, 401);
    const auth = { Authorization: 'Bearer k', 'Content-Type': 'application/json' };
    const put = await fetch(base + '/api/review/admin/ads/ad', { method: 'POST', headers: auth, body: JSON.stringify(ad({ url: 'https://launch.kaptra.xyz/' })) });
    assert.equal(put.status, 200);
    const v = await (await fetch(base + '/api/review/admin/ads', { headers: auth })).json();
    assert.equal(v.ads[0].state, 'live');
  } finally { srv.close(); }
});
