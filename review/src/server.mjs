#!/usr/bin/env node
// Kaptra token review service. Settings come from the environment
// (deploy/server-review.sh writes them to /etc/kaptra/review.env):
//
//   REVIEW_LISTEN      [127.0.0.1:8093]
//   REVIEW_DATA        [/var/lib/kaptra/review]   applications, decisions, logos
//   REVIEW_PUBLIC_URL  [https://tokens.kaptra.xyz] where logos are served from
//   REVIEW_ADMIN_KEY   the team's key for the admin page (long random string)
//   ANTHROPIC_API_KEY  the AI reviewer; without it only the rules run and the rest waits for a person
//   REVIEW_MODEL       [claude-opus-5-5]
//   REVIEW_AI_PER_DAY  [100]  AI reviews in 24 hours at most; past it applications wait for a person
//   KAPTRA_REST        [http://127.0.0.1:1317]
//   KAPTRA_RPC         [http://127.0.0.1:26657]  to tell AI agents' keys (x/agent has no REST route)
//
// Public:  POST /api/review/apply   GET /api/review/application/<id>   GET /api/review/ (how to apply, for AI agents)
//          GET /api/review/status?owner=&symbol=   GET /api/review/tokens   GET /api/review/logo/<id>
//          GET /api/review/ads (ad slots of the explorer)   GET /api/review/ad-image/<id>
// Team:    /admin/ (page) and /api/review/admin/* with  Authorization: Bearer <REVIEW_ADMIN_KEY>
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { Reviewer } from './ai.mjs';
import { Chain } from './chain.mjs';
import { Review } from './service.mjs';
import { Ads } from './ads.mjs';

// what an AI agent (or a person with curl) reads to apply without a page
export const HELP = {
  service: 'Kaptra token review',
  about: 'Before a token is issued on Kaptra through its apps, SDK or MCP wallet it is checked (rules + AI). Approved tokens get the "verified by Kaptra" mark and appear in the catalog at https://tokens.kaptra.xyz/#catalog, split into Made by AI and Made by human.',
  apply: {
    method: 'POST', path: '/api/review/apply', content_type: 'application/json',
    fields: {
      owner: 'kptr1... address that will create the token (required)',
      kind: '"token" (token factory, fee $10 in KPTR, USDC or USDT) or "launch" (launchpad, fee in USDC)',
      name: 'token name, up to 64 characters (required)',
      symbol: 'ticker, 2-12 latin letters and digits (required)',
      description: 'what the token is for; AI agents: at least 20 characters (required for made_by "ai")',
      website: 'project website; optional for made_by "ai"; a domain registered less than 3 months ago is refused',
      contact: 'optional',
      made_by: '"ai" when an AI agent applies on its own, otherwise "human"',
      agent: 'optional: which agent or model is applying',
      logo: 'optional data:image/png;base64,... up to 300 KB',
    },
    limits: 'at most 5 applications a day from one owner address, 6 requests a minute from one IP',
  },
  pending: 'status "pending" means a person on the Kaptra team decides: pending_reasons says why, decide_by says by when (24 hours)',
  then: 'GET /api/review/application/<id> until status is approved or rejected (checking takes up to a few minutes), then create the token from the owner address with exactly the same name and ticker. It is marked verified within a minute.',
  status: 'GET /api/review/status?owner=kptr1...&symbol=TICKER',
  catalog: 'GET /api/review/tokens: verified tokens with made_by ("ai" | "human") and ai_evidence ("agent_key": the creator is an agent key with an owner budget on chain; "declared": the applicant said so)',
  sdk: 'npm kaptra-agent: KaptraAgent.createToken / launchToken, KaptraReview; MCP wallet kaptra-mcp with kaptra_token_review and kaptra_create_token',
};

const ADMIN_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'admin', 'index.html');

export function createServer(review, { adminKey = '', maxPerMinute = 6 } = {}) {
  const hits = new Map(); const fails = new Map();
  const limited = (map, key, max, windowMs) => {
    const now = Date.now();
    const list = (map.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now); map.set(key, list);
    if (map.size > 10_000) map.clear();
    return list.length > max;
  };
  const sendJson = (res, code, obj, extra = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
    res.end(JSON.stringify(obj));
  };
  const body = (req, max) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const json = async (req, max = 16_384) => { try { return JSON.parse((await body(req, max)) || '{}'); } catch (e) { if (e.code === 413) throw e; throw Object.assign(new Error('bad JSON'), { code: 400 }); } };
  const ads = review.ads || null;
  const keyHash = adminKey ? crypto.createHash('sha256').update(adminKey).digest() : null;
  const isAdmin = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!keyHash || !m) return false;
    return crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1].trim()).digest(), keyHash);
  };

  return http.createServer(async (req, res) => {
    let send = sendJson;
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    // X-Real-IP comes from nginx (Cloudflare's header is trusted there only from Cloudflare's
    // addresses); a raw CF-Connecting-IP can be typed by anyone who calls the server directly
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    try {
      // ------------------------------------------------ the admin page
      if (req.method === 'GET' && (p === '/admin' || p === '/admin/')) {
        if (p === '/admin') { res.writeHead(301, { Location: '/admin/' }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow',
          'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" });
        return res.end(fs.readFileSync(ADMIN_HTML));
      }
      // ------------------------------------------------ public (the apps on every subdomain call it)
      const cors = { 'Access-Control-Allow-Origin': '*' };
      if (p.startsWith('/api/review/') && !p.startsWith('/api/review/admin/')) {
        if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' }); return res.end(); }
        const orig = send; send = (r, c, o, extra = {}) => orig(r, c, o, { ...cors, ...extra });
      }
      if (req.method === 'GET' && (p === '/api/review' || p === '/api/review/')) return send(res, 200, HELP, { 'Cache-Control': 'public, max-age=300' });
      if (req.method === 'GET' && p === '/api/review/tokens') return send(res, 200, review.publicTokens(), { 'Cache-Control': 'public, max-age=30', 'Access-Control-Allow-Origin': '*' });
      // ad slots of the explorer: a small JSON list, no cookies, nothing about the visitor is kept
      if (req.method === 'GET' && p === '/api/review/ads') return send(res, 200, ads ? ads.publicAds(review.publicUrl) : { ads: [] }, { 'Cache-Control': 'public, max-age=60' });
      if (req.method === 'GET' && (p.startsWith('/api/review/logo/') || p.startsWith('/api/review/ad-image/'))) {
        const l = review.store.getLogo(p.split('/').pop());
        if (!l) return send(res, 404, { error: 'no logo' });
        res.writeHead(200, { 'Content-Type': l.type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Access-Control-Allow-Origin': '*' });
        return res.end(l.data);
      }
      if (req.method === 'GET' && p.startsWith('/api/review/application/')) {
        const a = review.apps[p.split('/').pop()];
        return a ? send(res, 200, review.view(a)) : send(res, 404, { error: 'application not found' });
      }
      if (req.method === 'GET' && p === '/api/review/status') {
        const a = review.find(url.searchParams.get('owner'), url.searchParams.get('symbol'));
        return send(res, 200, a ? review.view(a) : { status: 'none' });
      }
      if (req.method === 'POST' && p === '/api/review/apply') {
        if (limited(hits, ip, maxPerMinute, 60_000)) return send(res, 429, { error: 'Too many requests, try again in a minute' });
        const j = await json(req, 600_000); // the logo comes inside, up to 300 KB before base64
        return send(res, 200, review.apply(j));
      }
      // ------------------------------------------------ the team
      if (p.startsWith('/api/review/admin/')) {
        if (limited(fails, ip, 20, 10 * 60_000) && !isAdmin(req)) return send(res, 429, { error: 'Too many attempts, wait 10 minutes' });
        if (!isAdmin(req)) return send(res, 401, { error: keyHash ? 'wrong admin key' : 'REVIEW_ADMIN_KEY is not set on the server' });
        fails.delete(ip);
        const sub = p.slice('/api/review/admin/'.length);
        if (req.method === 'GET' && sub === 'applications') return send(res, 200, { applications: review.adminList({ status: url.searchParams.get('status') || '' }), ai: review.reviewer?.enabled ? review.reviewer.model : '' });
        if (req.method === 'GET' && sub === 'settings') return send(res, 200, { settings: review.store.settings, ai: review.reviewer?.enabled ? review.reviewer.model : '' });
        if (req.method === 'POST' && sub === 'settings') return send(res, 200, { settings: review.setSettings(await json(req)) });
        if (req.method === 'POST' && sub === 'decide') { const j = await json(req); return send(res, 200, review.decide(j.id, j.decision, j.note)); }
        if (req.method === 'POST' && sub === 'recheck') { const j = await json(req); return send(res, 200, await review.recheck(j.id)); }
        if (req.method === 'GET' && sub === 'tokens') return send(res, 200, { tokens: Object.values(review.tokens).map((t) => ({ ...t, logoUrl: review.logoUrl(t.logo) })) });
        if (req.method === 'POST' && sub === 'token') return send(res, 200, await review.putToken(await json(req, 600_000)));
        if (req.method === 'POST' && sub === 'token/remove') { const j = await json(req); review.removeToken(j.denom); return send(res, 200, { ok: true }); }
        if (sub.startsWith('ads') || sub.startsWith('advertiser')) {
          if (!ads) return send(res, 404, { error: 'ads are off' });
          if (req.method === 'GET' && sub === 'ads') return send(res, 200, ads.adminView(review.publicUrl));
          if (req.method === 'POST' && sub === 'ads/ad') return send(res, 200, ads.putAd(await json(req, 600_000)));
          if (req.method === 'POST' && sub === 'ads/remove') { ads.removeAd((await json(req)).id); return send(res, 200, { ok: true }); }
          if (req.method === 'POST' && sub === 'ads/settings') return send(res, 200, { settings: ads.setSettings(await json(req)) });
          if (req.method === 'POST' && sub === 'advertiser') return send(res, 200, await ads.putAdvertiser(await json(req)));
          if (req.method === 'POST' && sub === 'advertiser/decide') { const j = await json(req); return send(res, 200, ads.decideAdvertiser(j.id, j.decision, j.note)); }
          if (req.method === 'POST' && sub === 'advertiser/recheck') return send(res, 200, await ads.recheckAdvertiser((await json(req)).id));
          if (req.method === 'POST' && sub === 'advertiser/remove') { ads.removeAdvertiser((await json(req)).id); return send(res, 200, { ok: true }); }
          return send(res, 404, { error: 'not found' });
        }
        if (req.method === 'GET' && sub === 'log') return send(res, 200, { log: review.store.data.log.slice(0, 300) });
        return send(res, 404, { error: 'not found' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 400, { error: e.message });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const store = new Store(env.REVIEW_DATA || '/var/lib/kaptra/review');
  const review = new Review({
    store, reviewer: new Reviewer(), chain: new Chain(env.KAPTRA_REST || 'http://127.0.0.1:1317', { rpc: env.KAPTRA_RPC || 'http://127.0.0.1:26657' }),
    publicUrl: env.REVIEW_PUBLIC_URL || 'https://tokens.kaptra.xyz', aiPerDay: Number(env.REVIEW_AI_PER_DAY || 100),
  });
  const site = env.REVIEW_SITE || 'https://' + new URL(review.publicUrl || 'https://tokens.kaptra.xyz').hostname.replace(/^tokens\./, '');
  review.ads = new Ads(store, { site, tokens: () => Object.values(review.tokens) });
  // applications that were being checked when the service stopped
  for (const a of Object.values(review.apps)) if (a.status === 'checking') review.run(a.id);
  setInterval(() => review.linkAll(), 30_000).unref();
  const [host, port] = (env.REVIEW_LISTEN || '127.0.0.1:8093').split(':');
  createServer(review, { adminKey: env.REVIEW_ADMIN_KEY || '' }).listen(Number(port), host, () => {
    console.log(`kaptra-review on ${host}:${port}; AI: ${review.reviewer.enabled ? review.reviewer.model : 'off (no ANTHROPIC_API_KEY)'}; admin key: ${env.REVIEW_ADMIN_KEY ? 'set' : 'NOT SET'}`);
  });
}
