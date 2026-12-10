// End-to-end check of the teller service on a running localnet, with a game's server written in Python:
//   ./scripts/localnet.sh start 2 && node games/ts/e2e/service.mjs
// The service is the built command (dist/cli.js), started the way a game would start it, and stopped and started again
// half-way to see that nothing is forgotten.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GameBank, newGameMnemonic, watchKeyOf, watchedWallet } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-localnet/node0`;
const bin = process.env.KAPTRAD ?? "kaptrad";
const kaptrad = (...a) => execFileSync(bin, [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);

const dir = mkdtempSync(join(tmpdir(), "kaptra-service-"));
const words = newGameMnemonic(), token = "e2e-token-" + Math.random().toString(36).slice(2).padEnd(12, "x");
const symbol = "SVC" + Date.now().toString(36).slice(-5).toUpperCase(), limitsFile = join(dir, "limits.json");
const env = {
  ...process.env, KAPTRA_RPC: rpc, KAPTRA_WORDS: words, KAPTRA_TOKEN: token, KAPTRA_GAME_URL: "http://127.0.0.1:9311/kaptra", KAPTRA_SYMBOL: symbol, KAPTRA_COIN_NAME: "Service Gold",
  KAPTRA_SUBDENOM: "gold", KAPTRA_PORT: "8911", KAPTRA_DB: join(dir, "teller.sqlite"), KAPTRA_MAX: "500", KAPTRA_PER_PLAYER_DAY: "700", KAPTRA_LIMITS: limitsFile,
  KAPTRA_TELLER: "http://127.0.0.1:8911", GAME_PORT: "9311", GAME_DB: join(dir, "game.sqlite"), NODE_NO_WARNINGS: "1",
};
const children = [], output = [];
const start = (name, command, args) => {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { output.push(`[${name}] ${d}`); if (process.env.VERBOSE) process.stderr.write(`[${name}] ${d}`); });
  children.push(child);
  return child;
};
const game = async (method, path) => { const r = await fetch(`http://127.0.0.1:9311${path}`, { method }); return { status: r.status, body: await r.json() }; };
const service = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:8911${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const until = async (what, check, ms = 60000) => { const end = Date.now() + ms; for (;;) { try { const v = await check(); if (v) return v; } catch { /* not yet */ } if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(300); } };
const over = (id) => until(`operation ${id} is over`, async () => { const op = (await service("GET", `/v1/op?id=${id}`)).body; return (op.state === "done" || op.state === "undone") && op.settled ? op : null; });

try {
  // The game's address is known from the words alone, so the treasury can fund it before the service ever starts.
  const address = (await watchKeyOf({ mnemonic: words, subdenom: "gold" })).split(".")[0];
  step(`Treasury gives the game ${address} 150 KPTR`);
  kaptrad("tx", "bank", "send", "treasury", address, "150000000ukptr", "--chain-id", process.env.CHAIN_ID ?? "kaptra-local-1", "--gas-prices", "0.0025ukptr", "-y");
  await sleep(5000);

  step("The game's server (Python) and the teller service (the built command) start");
  start("game", "python3", [join(here, "../examples/python/game_server.py")]);
  let teller = start("teller", process.execPath, [join(here, "../dist/cli.js")]);
  await until("the service answers", async () => (await fetch("http://127.0.0.1:8911/health")).ok);
  const status = (await service("GET", "/v1/status")).body;
  assert.equal(status.connected, true); assert.equal(status.locked, null); assert.match(status.chain, /^[a-z0-9-]+:[0-9A-F]{64}$/);
  console.log(`  network ${status.chain.slice(0, 30)}..., ${status.gas} ukptr left for fees after creating the currency`);
  assert.ok(BigInt(status.gas) < 50000000n, "the creation fee was charged");
  assert.equal((await fetch("http://127.0.0.1:8911/v1/status")).status, 401);

  step("Player 42 earns 1000 in the game and takes 300 to the wallet");
  for (let i = 0; i < 10; i++) await game("POST", "/play?player=42");
  const out = await game("POST", "/to-wallet?player=42&amount=300");
  assert.equal(out.body.ok, true, JSON.stringify(out.body));
  const done = await over(out.body.op.id);
  assert.equal(done.state, "done"); assert.match(done.hash, /^[0-9A-F]{64}$/);
  let me = (await game("GET", "/me?player=42")).body;
  assert.deepEqual([me.game, me.wallet.balance], [700, "300"]);

  step("The network itself says the same: asked directly, not through the service");
  const watch = await GameBank.connect({ rpc, mnemonic: words, currency: { subdenom: "gold", name: "Service Gold", symbol } });
  assert.equal(me.wallet.address, await watch.walletOf(42));
  assert.equal(me.wallet.address, watchedWallet(await watchKeyOf({ mnemonic: words, subdenom: "gold" }), 42));
  assert.equal(await watch.balanceOf(42), 300n);
  assert.equal(await watch.outcome(done.hash, done.lastHeight), "done");

  step("The limits hold: more than 500 at once, more than 700 a day, more than the game or the wallet has");
  assert.equal((await game("POST", "/to-wallet?player=42&amount=501")).body.refusal, "max");
  assert.equal((await game("POST", "/to-wallet?player=42&amount=401")).body.refusal, "player-day");
  assert.equal((await game("POST", "/to-game?player=42&amount=301")).body.refusal, "wallet");
  assert.equal((await game("POST", "/to-wallet?player=43&amount=10")).body.refusal, "funds");

  step("The limits file pauses the service while it runs, and lets it go again");
  writeFileSync(limitsFile, '{"paused": true}');
  await until("the pause is seen", async () => (await service("GET", "/v1/status")).body.paused === true, 15000);
  assert.equal((await game("POST", "/to-game?player=42&amount=1")).body.refusal, "paused");
  rmSync(limitsFile);
  await until("the pause is lifted", async () => (await service("GET", "/v1/status")).body.paused === false, 15000);

  step("100 come back into the game");
  const back = await until("accepted", async () => { const a = await game("POST", "/to-game?player=42&amount=100"); return a.body.ok ? a : null; }, 15000);
  assert.equal((await over(back.body.op.id)).state, "done");
  me = (await game("GET", "/me?player=42")).body;
  assert.deepEqual([me.game, me.wallet.balance], [800, "200"]);

  step("The service is killed right after it took a request, and started again: the operation is finished, once");
  const cut = await game("POST", "/to-wallet?player=42&amount=150");
  assert.equal(cut.body.ok, true);
  teller.kill("SIGKILL");
  await until("the service is gone", async () => { try { await fetch("http://127.0.0.1:8911/health"); return false; } catch { return true; } });
  teller = start("teller", process.execPath, [join(here, "../dist/cli.js")]);
  await until("the service answers again", async () => (await fetch("http://127.0.0.1:8911/health")).ok);
  const ended = await over(cut.body.op.id);
  me = (await game("GET", "/me?player=42")).body;
  console.log(`  the interrupted operation ended as "${ended.state}"`);
  // Whichever way it ended, the money is whole: either it is in the wallet or it is back in the game.
  assert.deepEqual([me.game, me.wallet.balance], ended.state === "done" ? [650, "350"] : [800, "200"]);
  assert.equal(await watch.balanceOf(42), BigInt(me.wallet.balance));
  assert.equal(me.game + Number(me.wallet.balance), 1000);
  assert.equal((await service("GET", "/v1/open")).body.ops.length, 0);

  step("The service stops cleanly on SIGTERM");
  const exited = new Promise((resolve) => teller.once("exit", (code) => resolve(code)));
  teller.kill("SIGTERM");
  assert.equal(await exited, 0);
  assert.ok(!output.join("").includes(words.split(" ").slice(0, 3).join(" ")), "the secret words were printed");
  watch.disconnect();
  console.log("\nALL OK");
} catch (e) {
  console.error(output.join(""));
  throw e;
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
}
