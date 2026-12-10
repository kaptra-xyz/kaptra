#!/usr/bin/env node
// kaptra-teller: the teller service (serve.ts), started from environment variables. For a game whose server is not Node.
//
//   KAPTRA_RPC=https://rpc.kaptra.xyz KAPTRA_WORDS="..." KAPTRA_TOKEN=... KAPTRA_GAME_URL=http://127.0.0.1:9000/kaptra \
//   KAPTRA_SYMBOL=MGGOLD KAPTRA_COIN_NAME="My Game Gold" npx kaptra-teller
//
// See `kaptra-teller --help` and the README, "A game that is not Node".
import { GameBank, newGameMnemonic } from "./index.ts";
import { PgStore } from "./pg.ts";
import { fileLimits, serve } from "./serve.ts";
import { SqliteStore } from "./sqlite.ts";
import type { Limits, Store } from "./teller.ts";

const HELP = `kaptra-teller: Kaptra for a game on any language. Runs next to the game's server.

  kaptra-teller            start the service
  kaptra-teller words      print new secret words for a game and stop
  kaptra-teller token      print a new token and stop

Required:
  KAPTRA_RPC            a Kaptra node, e.g. https://rpc.kaptra.xyz
  KAPTRA_WORDS          the game's secret words (kaptra-teller words)
  KAPTRA_TOKEN          the secret the game's server and this service share, 16 characters or more (kaptra-teller token)
  KAPTRA_GAME_URL       where the game's server answers /debit, /credit and /end, e.g. http://127.0.0.1:9000/kaptra
  KAPTRA_SYMBOL         the currency's symbol on the network, e.g. MGGOLD
  KAPTRA_COIN_NAME      its name, e.g. "My Game Gold"

Optional:
  KAPTRA_SUBDENOM       its short name inside the game's address, lowercase letters and digits (default: coin)
  KAPTRA_MAX_SUPPLY     the most that can ever exist; set when the currency is created, kept by the network
  KAPTRA_PLAYER_WORDS   separate secret words for the players' wallets
  KAPTRA_DB             a file for the operations (default ./kaptra-teller.sqlite), or postgres://... (needs: npm install pg)
  KAPTRA_HOST           default 127.0.0.1. The service is not for the internet
  KAPTRA_PORT           default 8787
  KAPTRA_MIN, KAPTRA_MAX, KAPTRA_PER_PLAYER_DAY, KAPTRA_PER_DAY, KAPTRA_PER_MINUTE    the limits
  KAPTRA_LIMITS         a JSON file that overrides the limits while the service runs, e.g. {"paused": true}
`;

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
function need(name: string): string { const v = env(name); if (!v) throw new Error(`${name} is not set (kaptra-teller --help)`); return v; }
function whole(name: string): bigint | undefined {
  const v = env(name);
  if (v === undefined) return undefined;
  if (!/^[1-9]\d{0,38}$/.test(v)) throw new Error(`${name}: a whole number above zero is expected`);
  return BigInt(v);
}

async function store(where: string): Promise<{ store: Store; close(): Promise<void> }> {
  if (/^postgres(ql)?:\/\//.test(where)) {
    const name = "pg";
    let pg: any;
    try { pg = await import(name); } catch { throw new Error("KAPTRA_DB is a PostgreSQL address, and the package pg is not installed: npm install pg"); }
    const pool = new (pg.default ?? pg).Pool({ connectionString: where, max: 4 });
    const s = new PgStore((sql, params) => pool.query(sql, params));
    await s.migrate();
    return { store: s, close: () => pool.end() };
  }
  const s = await SqliteStore.open(where);
  return { store: s, close: async () => s.close() };
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "--help" || command === "-h" || command === "help") { process.stdout.write(HELP); return; }
  if (command === "words") { console.log(newGameMnemonic()); return; }
  if (command === "token") { console.log((await import("node:crypto")).randomBytes(24).toString("base64url")); return; }
  if (command !== undefined) throw new Error(`unknown command "${command}" (kaptra-teller --help)`);

  const log = (message: string) => console.error(`${new Date().toISOString()} kaptra-teller: ${message}`);
  const token = need("KAPTRA_TOKEN"), gameUrl = need("KAPTRA_GAME_URL");
  const host = env("KAPTRA_HOST") ?? "127.0.0.1", port = Number(env("KAPTRA_PORT") ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("KAPTRA_PORT: a port number is expected");
  const perMinute = whole("KAPTRA_PER_MINUTE");
  const defaults: Limits = { min: whole("KAPTRA_MIN"), max: whole("KAPTRA_MAX"), perPlayerDay: whole("KAPTRA_PER_PLAYER_DAY"), perDay: whole("KAPTRA_PER_DAY"), perMinute: perMinute === undefined ? undefined : Number(perMinute) };
  const limits = fileLimits(env("KAPTRA_LIMITS"), defaults, { log });
  await limits();

  const bank = await GameBank.connect({
    rpc: need("KAPTRA_RPC"), mnemonic: need("KAPTRA_WORDS"), playersMnemonic: env("KAPTRA_PLAYER_WORDS"),
    currency: { subdenom: env("KAPTRA_SUBDENOM") ?? "coin", name: need("KAPTRA_COIN_NAME"), symbol: need("KAPTRA_SYMBOL"), maxSupply: env("KAPTRA_MAX_SUPPLY") },
  });
  log(`the game's address is ${bank.address}`);
  const denom = await bank.ready();
  const kept = await store(env("KAPTRA_DB") ?? "./kaptra-teller.sqlite");
  const service = await serve({ bank, store: kept.store, token, game: gameUrl, host, port, limits, log });
  log(`the currency is ${denom}`);
  log(`listening on http://${host}:${service.port}; the game is asked at ${gameUrl}`);
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") log("WARNING: the service listens on an address other machines can reach. Whoever has the token can move every player's money: keep it behind a firewall.");
  if (defaults.perDay === undefined && !env("KAPTRA_LIMITS")) log("no KAPTRA_PER_DAY: nothing limits how much the whole game lets out in a day");

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: stopping`);
    void service.close().then(() => kept.close()).then(() => bank.disconnect()).catch((e) => log(String(e?.message ?? e))).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

// The secret words never reach the output: an error's text is checked for them before it is printed.
main().catch((e) => {
  let text = String(e?.message ?? e);
  for (const secret of [process.env.KAPTRA_WORDS, process.env.KAPTRA_PLAYER_WORDS, process.env.KAPTRA_TOKEN]) if (secret && secret.length > 3) text = text.split(secret).join("***");
  console.error(`kaptra-teller: ${text}`);
  process.exit(1);
});
