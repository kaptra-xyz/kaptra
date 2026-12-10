// kaptra-game/serve: the teller as a small HTTP service, for a game whose server is not written for Node.
//
// The game's server (C#, Go, Python, anything) runs this next to itself and talks to it over HTTP on the same machine:
//
//   game server  --POST /v1/out {player, amount}-->  teller service  --signs, sends-->  Kaptra
//   game server  <--POST /debit, /credit, /end-----  teller service
//
// Nothing changes in how money is kept whole: this is the same Teller (teller.ts) with the same store, and the game's two
// functions, debit and credit, are two HTTP handlers of the game's server instead of two functions in the same process.
// Both must be safe to call twice with the same operation id, exactly as in the README.
//
// The service holds the game's secret words. It listens on 127.0.0.1 unless told otherwise, and every request must carry the
// token. Players never talk to it: the game's own server does, after it has checked who the player is.
//
//   const service = await serve({ bank, store, token, game: "http://127.0.0.1:9000/kaptra" });
//   ...
//   await service.close();
//
// The command `kaptra-teller` (cli.ts) starts it from environment variables.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { Teller } from "./teller.ts";
import type { Bank, Game, Limits, Op, Status, Store, TellerOptions } from "./teller.ts";

export interface ServeOptions {
  bank: Bank; store: Store;
  /** The shared secret. Every request to the service carries it (`Authorization: Bearer <token>`), and so does every request the service makes to the game. At least 16 characters. */
  token: string;
  /**
   * Where the game's server answers: a base address ("http://127.0.0.1:9000/kaptra": the service posts to .../debit, .../credit
   * and .../end), or a Game with debit and credit when the service is built into a Node program.
   */
  game: string | Game;
  /** Default 127.0.0.1: the service is not for the internet. */
  host?: string;
  /** Default 8787. 0: any free port (see `port` of the result). */
  port?: number;
  limits?: () => Limits | Promise<Limits>;
  /** How long the game's server may take to answer debit or credit, ms. Default 10000. After that the operation waits and the game is asked again. */
  gameTimeoutMs?: number;
  /** Passed on to the Teller. */
  sweepMs?: number; giveUpSec?: number; creatingSec?: number; memo?: string; lowGas?: bigint;
  /** How long close() waits for what is being sent, ms. Default 5000. */
  closeMs?: number;
  /** False: this service only takes requests, another process signs (see "Several server processes" in the README). Default true. */
  teller?: boolean;
  log?: (message: string) => void;
}
export interface Service { server: Server; teller: Teller; port: number; close(): Promise<void> }

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** An operation as it goes over the wire: amounts are text, because JSON numbers lose large ones. */
export const wire = (op: Op) => ({ id: op.id, kind: op.kind, player: op.player, amount: op.amount.toString(), state: op.state, hash: op.hash, lastHeight: op.lastHeight, earlier: op.earlier, settled: op.settled, chain: op.chain, ageSec: op.ageSec });

/** The game's debit and credit as two HTTP handlers of the game's server, plus `end`, which tells it an operation is over. */
export function httpGame(base: string, token: string, o: { timeoutMs?: number; log?: (message: string) => void } = {}): Game & { end(op: Op): Promise<void> } {
  const root = base.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(root)) throw new Error("game: an address that begins with http:// or https:// is expected");
  const post = async (path: string, body: unknown): Promise<any> => {
    const answer = await fetch(`${root}/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(o.timeoutMs ?? 10000), redirect: "error" });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`the game answered ${answer.status} to ${path}`);
    try { return text ? JSON.parse(text) : {}; } catch { throw new Error(`the game's answer to ${path} is not JSON`); }
  };
  return {
    // Only a plain {"ok": true} or {"ok": false} is an answer. Anything else means "ask later", so a broken handler never
    // looks like "the player has no money" (which would drop the operation) or like "taken" (which would mint for nothing).
    async debit(player, amount, opId) {
      const answer = await post("debit", { op: opId, player, amount: amount.toString() });
      if (answer?.ok === true) return true;
      if (answer?.ok === false) return false;
      throw new Error('the game\'s answer to debit has no "ok": true or false');
    },
    async credit(player, amount, opId, why) {
      const answer = await post("credit", { op: opId, player, amount: amount.toString(), why });
      if (answer?.ok !== true) throw new Error('the game\'s answer to credit has no "ok": true');
    },
    async end(op) { await post("end", wire(op)); },
  };
}

const same = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

async function body(req: IncomingMessage): Promise<any> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) { size += part.length; if (size > 16384) throw new Refused(413, "the request is too large"); parts.push(part as Buffer); }
  if (!size) return {};
  try { const value = JSON.parse(Buffer.concat(parts).toString("utf8")); if (value && typeof value === "object" && !Array.isArray(value)) return value; } catch { /* below */ }
  throw new Refused(400, "the request's body is not a JSON object");
}
function player(value: unknown): number {
  const n = typeof value === "string" && /^\d{1,10}$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 2 ** 31 - 1) throw new Refused(400, '"player": a whole number from 1 to 2147483647 is expected');
  return n;
}
function amount(value: unknown): string {
  // A JSON number is taken only while it is exact; larger amounts come as text.
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^\d{1,39}$/.test(value)) return value;
  throw new Refused(400, '"amount": a whole number is expected (as text when it is larger than 9007199254740991)');
}

/** Starts the service. It answers once the store is bound to the bank's network and the port is open. */
export async function serve(o: ServeOptions): Promise<Service> {
  if (typeof o.token !== "string" || o.token.length < 16) throw new Error("token: at least 16 characters are expected");
  const log = o.log ?? ((message: string) => console.error(`kaptra-teller: ${message}`));
  const remote = typeof o.game === "string" ? httpGame(o.game, o.token, { timeoutMs: o.gameTimeoutMs, log }) : null;
  const game: Game = remote ?? (o.game as Game);
  const options: TellerOptions = {
    bank: o.bank, store: o.store, game, teller: o.teller ?? true, limits: o.limits, memo: o.memo, sweepMs: o.sweepMs, giveUpSec: o.giveUpSec, creatingSec: o.creatingSec, lowGas: o.lowGas, log,
    // Told once and not asked again: the game that must know for certain reads GET /v1/op.
    onEnd: (op) => { if (remote) void remote.end(op).catch((e) => log(`operation ${op.id}: the game was not told it is over: ${String(e?.message ?? e)}`)); },
  };
  const teller = await Teller.open(options);

  const statusWire = (s: Status) => ({ ...s, gas: s.gas.toString() });
  const routes: Record<string, (req: IncomingMessage, query: URLSearchParams) => Promise<unknown>> = {
    "POST /v1/out": async (req) => asked(await teller.out(...(await move(req)))),
    "POST /v1/in": async (req) => asked(await teller.in(...(await move(req)))),
    "GET /v1/wallet": async (_, q) => { const w = await teller.wallet(player(q.get("player"))); return { address: w.address, balance: w.balance.toString(), busy: w.busy }; },
    "GET /v1/op": async (_, q) => { const op = await o.store.get(String(q.get("id") ?? "")); if (!op) throw new Refused(404, "no such operation"); return wire(op); },
    "GET /v1/open": async (_, q) => ({ ops: (await o.store.open(q.has("player") ? player(q.get("player")) : undefined)).map(wire) }),
    "GET /v1/status": async (_, q) => statusWire(await teller.status(Number(q.get("maxAgeMs")) || 0)),
    "GET /v1/owed": async () => ({ from: await o.store.identity(), owed: (await teller.owed()).map((p) => ({ player: p.player, amount: p.amount.toString() })) }),
    "POST /v1/move-to-new-network": async (req) => {
      const from = (await body(req)).from;
      if (typeof from !== "string" || !from) throw new Refused(400, '"from": the old network\'s identity is expected, as GET /v1/owed gives it');
      try { const moved = await teller.moveToNewNetwork(from); return { players: moved.players, amount: moved.amount.toString() }; }
      catch (e) { throw new Refused(409, String((e as Error)?.message ?? e)); }
    },
  };
  const move = async (req: IncomingMessage): Promise<[number, string]> => { const b = await body(req); return [player(b.player), amount(b.amount)]; };
  const asked = (a: Awaited<ReturnType<Teller["out"]>>) => (a.ok ? { ok: true, op: wire(a.op), pending: !!a.pending } : { ok: false, refusal: a.refusal });

  const send = (res: ServerResponse, status: number, value: unknown) => {
    const text = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
    res.end(text);
  };
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://teller");
      // The one thing answered without the token: is the process up. It says nothing else.
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
      const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!same(given, o.token)) { req.resume(); return send(res, 401, { error: "the token is missing or wrong" }); }
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) { req.resume(); return send(res, 404, { error: "no such address" }); }
      send(res, 200, await route(req, url.searchParams));
    })().catch((e) => {
      if (e instanceof Refused) return send(res, e.status, { error: e.message });
      // The network did not answer, the store is away: the request did nothing that is not written down. The game asks again.
      log(`${req.method} ${req.url}: ${String(e?.message ?? e)}`);
      if (!res.headersSent) send(res, 503, { error: "not now, ask again" }); else res.destroy();
    });
  });
  server.requestTimeout = 30000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(o.port ?? 8787, o.host ?? "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  const address = server.address();
  return {
    server, teller, port: typeof address === "object" && address ? address.port : o.port ?? 8787,
    async close() {
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      teller.close();
      // What is being sent is let finish, but a node that never answers does not hold the shutdown: the next start takes it up.
      await Promise.race([teller.idle(), new Promise((resolve) => setTimeout(resolve, o.closeMs ?? 5000).unref())]);
    },
  };
}

/**
 * Limits that can be changed while the service runs: `defaults`, and over them whatever the JSON file at `path` says, e.g.
 * {"paused": true} or {"max": "100000", "perPlayerDay": "500000"}. The file is read again at most every `everyMs` (5000).
 * A file that is missing means "no overrides". A file that is there and can not be understood pauses new operations: a typo
 * in a limit must not turn into "no limit".
 */
export function fileLimits(path: string | undefined, defaults: Limits = {}, o: { everyMs?: number; log?: (message: string) => void; read?: (path: string) => Promise<string> } = {}): () => Promise<Limits> {
  let last: Limits = defaults, at = 0, said = "";
  const whole = (name: string, v: unknown): bigint | undefined => {
    if (v === undefined || v === null) return undefined;
    if ((typeof v === "number" && Number.isSafeInteger(v) && v > 0) || (typeof v === "string" && /^[1-9]\d{0,38}$/.test(v))) return BigInt(v);
    throw new Error(`"${name}": a whole number above zero is expected`);
  };
  return async () => {
    if (!path || (at && Date.now() - at < (o.everyMs ?? 5000))) return last;
    at = Date.now();
    let text: string | null = null;
    try { text = await (o.read ?? (async (p) => (await import("node:fs/promises")).readFile(p, "utf8")))(path); }
    catch (e) { if ((e as { code?: string })?.code !== "ENOENT") text = "!"; }
    try {
      const set = text === null ? {} : JSON.parse(text);
      if (!set || typeof set !== "object" || Array.isArray(set)) throw new Error("a JSON object is expected");
      if (set.paused !== undefined && typeof set.paused !== "boolean") throw new Error('"paused": true or false is expected');
      const perMinute = whole("perMinute", set.perMinute);
      last = {
        paused: set.paused ?? defaults.paused, min: whole("min", set.min) ?? defaults.min, max: whole("max", set.max) ?? defaults.max,
        perPlayerDay: whole("perPlayerDay", set.perPlayerDay) ?? defaults.perPlayerDay, perDay: whole("perDay", set.perDay) ?? defaults.perDay,
        perMinute: perMinute === undefined ? defaults.perMinute : Number(perMinute),
      };
      said = "";
    } catch (e) {
      const why = `the limits file ${path} can not be used (${String((e as Error)?.message ?? e)}): new operations are paused until it is put right`;
      if (why !== said) (o.log ?? ((m: string) => console.error(`kaptra-teller: ${m}`)))(why);
      said = why; last = { ...defaults, paused: true };
    }
    return last;
  };
}
