// The HTTP API the engine plugins talk to. JSON in, JSON out.
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isServerSecret, signToken, verifyToken } from "./auth.js";
import { Economy, GameError } from "./economy.js";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const GUEST = "guest:";

export interface ServerDeps { economy: Economy; serverSecret: string; chainId: string; log?: (line: string) => void }

export function createGameServer({ economy, serverSecret, chainId, log = console.log }: ServerDeps) {
  const cfg = economy.cfg;
  const hits = new Map<string, { t: number; n: number }>();

  const ipOf = (req: IncomingMessage) =>
    (cfg.trustProxy ? String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "") || req.socket.remoteAddress || "?";

  function cors(req: IncomingMessage, res: ServerResponse) {
    const origin = String(req.headers.origin ?? "");
    if (cfg.cors.includes("*")) res.setHeader("Access-Control-Allow-Origin", "*");
    else if (cfg.cors.includes(origin)) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); }
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  async function body(req: IncomingMessage): Promise<any> {
    let size = 0; const chunks: Buffer[] = [];
    for await (const c of req) { size += c.length; if (size > 8192) throw new GameError(413, "too_large", "request body too large"); chunks.push(c); }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new GameError(400, "bad_json", "body is not JSON"); }
  }
  const bearer = (req: IncomingMessage) => String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  function playerOf(req: IncomingMessage): string {
    const t = verifyToken(serverSecret, bearer(req));
    if (!t) throw new GameError(401, "no_session", "log the player in first (session token missing or expired)");
    return t.p;
  }
  function studioOnly(req: IncomingMessage) {
    if (!isServerSecret(serverSecret, bearer(req))) throw new GameError(401, "server_only", "this call needs the server secret; make it from your own backend, never from the game");
  }
  const str = (v: unknown, name: string, re: RegExp) => {
    if (typeof v !== "string" || !re.test(v)) throw new GameError(400, "bad_" + name, `bad or missing "${name}"`);
    return v;
  };
  const AMOUNT = /^\d{1,30}(\.\d{1,18})?$/;

  function limited(ip: string): boolean {
    const now = Date.now(), h = hits.get(ip);
    if (!h || now - h.t > 10_000) { hits.set(ip, { t: now, n: 1 }); return false; }
    return ++h.n > 100; // 100 requests per 10 s per IP
  }
  setInterval(() => { const old = Date.now() - 60_000; for (const [k, v] of hits) if (v.t < old) hits.delete(k); }, 60_000).unref();

  const info = () => ({
    game: "kaptra", chainId, currency: economy.currency.denom, symbol: economy.currency.symbol, name: economy.currency.name, decimals: economy.currency.decimals,
    guestLogin: cfg.guestLogin, allowWithdraw: cfg.allowWithdraw,
    rewards: Object.fromEntries(Object.entries(cfg.rewards).map(([k, r]) => [k, { amount: r.amount, cooldownSec: r.cooldownSec ?? 0, perDay: r.perDay ?? null }])),
    items: Object.fromEntries(Object.entries(cfg.items).map(([k, it]) => [k, { price: it.price, title: it.title ?? k }])),
  });

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname, m = req.method;
    const ip = ipOf(req);
    if (m === "GET" && (p === "/" || p === "/kaptra-game.js")) {
      const file = p === "/" ? "index.html" : "kaptra-game.js";
      try {
        const data = readFileSync(join(PUBLIC, file));
        res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" });
        return void res.end(data);
      } catch { return send(res, 404, { error: "not_found" }); }
    }
    if (limited(ip)) throw new GameError(429, "slow_down", "too many requests");
    if (m === "GET" && p === "/v1/health") return send(res, 200, { ok: true });
    if (m === "GET" && p === "/v1/info") return send(res, 200, info());

    if (m === "POST" && p === "/v1/session/guest") {
      if (!cfg.guestLogin) throw new GameError(403, "guest_off", "guest login is off; log players in through your backend");
      const b = await body(req);
      const deviceId = str(b.deviceId, "deviceId", /^[A-Za-z0-9_-]{16,128}$/);
      const id = GUEST + deviceId;
      if (!economy.store.get(id) && !economy.store.takeGuestSlot(ip, cfg.guestsPerIpPerDay)) throw new GameError(429, "too_many_guests", "too many new players from this network today");
      const pl = await economy.player(id);
      return send(res, 200, { token: signToken(serverSecret, id), player: id, address: pl.address });
    }
    if (m === "POST" && p === "/v1/session") {
      studioOnly(req);
      const b = await body(req);
      const id = str(b.playerId, "playerId", /^[\w.@:+-]{1,128}$/);
      if (id.startsWith(GUEST)) throw new GameError(400, "bad_playerId", `player ids starting with "${GUEST}" are reserved`);
      const pl = await economy.player(id);
      return send(res, 200, { token: signToken(serverSecret, id, Number(b.ttlSec) > 0 ? Number(b.ttlSec) : undefined), player: id, address: pl.address });
    }
    if (m === "GET" && p === "/v1/balance") return send(res, 200, await economy.balance(playerOf(req)));
    if (m === "POST" && p === "/v1/earn") {
      const id = playerOf(req); const b = await body(req);
      const r = await economy.earn(id, str(b.reward, "reward", /^[\w.-]{1,40}$/));
      log(`earn ${id} ${b.reward} ${r.amount} ${r.tx}`);
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/v1/buy") {
      const id = playerOf(req); const b = await body(req);
      const r = await economy.buy(id, str(b.item, "item", /^[\w.-]{1,40}$/));
      log(`buy ${id} ${b.item} ${r.amount} ${r.tx}`);
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/v1/spend") {
      const id = playerOf(req); const b = await body(req);
      const r = await economy.spend(id, str(b.amount, "amount", AMOUNT), typeof b.reason === "string" ? b.reason.slice(0, 100) : "");
      log(`spend ${id} ${r.amount} ${r.tx}`);
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/v1/withdraw") {
      const id = playerOf(req); const b = await body(req);
      const r = await economy.withdraw(id, String(b.to ?? ""), str(b.amount, "amount", AMOUNT));
      log(`withdraw ${id} ${b.to} ${r.amount} ${r.tx}`);
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/v1/admin/grant") {
      studioOnly(req); const b = await body(req);
      const id = str(b.playerId, "playerId", /^[\w.@:+-]{1,128}$/);
      const r = await economy.grant(id, str(b.amount, "amount", AMOUNT), typeof b.reason === "string" ? b.reason.slice(0, 100) : "");
      log(`grant ${id} ${r.amount} ${r.tx}`);
      return send(res, 200, r);
    }
    if (m === "GET" && p === "/v1/admin/balance") {
      studioOnly(req);
      return send(res, 200, await economy.balance(str(url.searchParams.get("playerId") ?? "", "playerId", /^[\w.@:+-]{1,128}$/)));
    }
    if (m === "GET" && p === "/v1/admin/stats") {
      studioOnly(req);
      const studio = await economy.chain.balance(economy.chain.studio, economy.currency.denom);
      const kptr = await economy.chain.balance(economy.chain.studio, "ukptr");
      return send(res, 200, { players: economy.store.count(), studio: economy.chain.studio, studioBalance: economy.show(studio), studioKptr: (Number(kptr) / 1e6).toString(), earnedToday: economy.show(economy.store.earnedTodayTotal()) });
    }
    throw new GameError(404, "not_found", `no ${m} ${p}`);
  }

  return createServer((req, res) => {
    cors(req, res);
    if (req.method === "OPTIONS") { res.writeHead(204); return void res.end(); }
    route(req, res).catch((e) => {
      if (e instanceof GameError) return send(res, e.status, { error: e.code, message: e.message });
      log(`error ${req.method} ${req.url}: ${e?.message ?? e}`);
      send(res, 500, { error: "server_error", message: "the server could not finish this; try again" });
    });
  });
}
