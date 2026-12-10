// The teller as an HTTP service: the store in a file, the game's two functions over HTTP, and the service's own addresses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { conformance, memoryGame } from "../src/conformance.ts";
import { FakeBank } from "../src/fake.ts";
import { fileLimits, httpGame, serve } from "../src/serve.ts";
import { SqliteStore } from "../src/sqlite.ts";
import { MemoryStore } from "../src/teller.ts";

const TOKEN = "test-token-0123456789";

/** A game's server in any language, as the service sees it: three handlers over a balance sheet. */
async function gameServer(o: { token?: string } = {}) {
  const game = memoryGame(), ended: any[] = [], seen: string[] = [];
  let answer: ((path: string) => { status: number; body: string } | undefined) | undefined;
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (part) => (text += part));
    req.on("end", () => {
      const path = req.url!.replace(/^\/kaptra\//, "");
      seen.push(path);
      const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
      if (req.headers.authorization !== `Bearer ${o.token ?? TOKEN}`) return reply(401, { error: "who are you" });
      const forced = answer?.(path);
      if (forced) return reply(forced.status, forced.body);
      const b = JSON.parse(text);
      if (path === "debit") return reply(200, { ok: game.debit(b.player, BigInt(b.amount), b.op) });
      if (path === "credit") { assert.ok(b.why === "in" || b.why === "undo"); game.credit(b.player, BigInt(b.amount), b.op, b.why); return reply(200, { ok: true }); }
      if (path === "end") { ended.push(b); return reply(200, {}); }
      reply(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    game, ended, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/kaptra`,
    force(f: typeof answer) { answer = f; },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

test("the teller keeps money whole with the store in a file (SQLite)", async () => {
  const stores: SqliteStore[] = [];
  await conformance(async () => {
    const store = await SqliteStore.open(":memory:"), game = memoryGame();
    stores.push(store);
    return { store, game, balance: game.balance, fund: game.fund };
  }, { log: () => {} });
  stores.forEach((s) => s.close());
});

test("the SQLite store keeps everything after the file is closed and opened again", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "kaptra-")), file = join(dir, "t.sqlite");
  try {
    let store = await SqliteStore.open(file);
    await store.bind("net:AA", null);
    const op = await store.create({ kind: "out", player: 5, amount: 123456789012345678901234567890n, chain: "net:AA" }, { perMinute: 6 });
    assert.ok(typeof op !== "string");
    await store.hold(op.id); await store.signed(op.id, "H1", 50, null); await store.signed(op.id, "H2", 51, "H1");
    assert.equal(await store.create({ kind: "out", player: 5, amount: 1n, chain: "net:AA" }, {}), "busy");
    store.close();
    store = await SqliteStore.open(file);
    const again = (await store.get(op.id))!;
    assert.deepEqual([again.state, again.hash, again.lastHeight, again.earlier, again.amount, await store.identity()], ["signed", "H2", 51, ["H1"], 123456789012345678901234567890n, "net:AA"]);
    assert.equal(await store.end(op.id, "done", false, { state: "signed", hash: "H1" }), false, "an answer about the replaced transaction must not end the operation");
    assert.equal(await store.end(op.id, "done", false, { state: "signed", hash: "H2" }), true);
    assert.deepEqual(await store.totals("net:AA"), [{ player: 5, kind: "out", state: "done", amount: 123456789012345678901234567890n }]);
    assert.equal(await store.get("1; DROP TABLE kaptra_ops"), null);
    store.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the teller keeps money whole when the game's debit and credit are HTTP handlers", async () => {
  const servers: Awaited<ReturnType<typeof gameServer>>[] = [];
  await conformance(async () => {
    const s = await gameServer();
    servers.push(s);
    return { store: new MemoryStore(), game: httpGame(s.url, TOKEN), balance: s.game.balance, fund: s.game.fund };
  }, { log: () => {} });
  await Promise.all(servers.map((s) => s.close()));
});

test("an answer of the game that is not a plain yes or no means 'ask later', never 'no money' and never 'taken'", async () => {
  const s = await gameServer(), game = httpGame(s.url, TOKEN, { timeoutMs: 300 });
  try {
    s.game.fund(1, 100n);
    for (const body of ["{}", '{"ok":"true"}', '{"ok":1}', "not json", '{"ok":null}', "[]", "null"]) {
      s.force(() => ({ status: 200, body }));
      await assert.rejects(Promise.resolve(game.debit(1, 10n, "a")), Error, `debit took ${body} for an answer`);
      await assert.rejects(Promise.resolve(game.credit(1, 10n, "a", "undo")), Error, `credit took ${body} for an answer`);
    }
    for (const status of [301, 400, 401, 404, 500, 503]) {
      s.force(() => ({ status, body: '{"ok":true}' }));
      await assert.rejects(Promise.resolve(game.debit(1, 10n, "a")));
      await assert.rejects(Promise.resolve(game.credit(1, 10n, "a", "undo")));
    }
    assert.equal(s.game.balance(1), 100n);
    s.force(undefined);
    assert.equal(await game.debit(1, 10n, "a"), true);
    assert.equal(await game.debit(1, 10n, "a"), true);
    assert.equal(await game.debit(1, 1000n, "b"), false);
    assert.equal(s.game.balance(1), 90n);
    await assert.rejects(Promise.resolve(httpGame(s.url, "another-token-0123456789").debit(1, 10n, "c")), /answered 401/);
  } finally { await s.close(); }
  assert.throws(() => httpGame("ftp://x", TOKEN), /http/);
});

test("the service: out, in, wallet, op, open, status, and what it refuses", async () => {
  const s = await gameServer(), bank = new FakeBank(), store = await SqliteStore.open(":memory:");
  const service = await serve({ bank, store, token: TOKEN, game: s.url, port: 0, sweepMs: 0, log: () => {}, limits: () => ({ min: 10, max: 500, perPlayerDay: 600 }) });
  const base = `http://127.0.0.1:${service.port}`;
  const call = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    s.game.fund(42, 1000n);
    // Without the token nothing but "it is up".
    assert.deepEqual(await (await fetch(base + "/health")).json(), { ok: true });
    for (const token of ["", "wrong", TOKEN + "x", TOKEN.slice(0, -1)]) assert.equal((await call("GET", "/v1/status", undefined, token)).status, 401);
    assert.equal((await fetch(base + "/v1/out", { method: "POST", body: '{"player":42,"amount":300}' })).status, 401);
    assert.equal(s.game.balance(42), 1000n);

    const out = await call("POST", "/v1/out", { player: 42, amount: 300 });
    assert.equal(out.status, 200);
    assert.deepEqual([out.body.ok, out.body.pending, out.body.op.kind, out.body.op.player, out.body.op.amount, out.body.op.state], [true, false, "out", 42, "300", "held"]);
    await service.teller.idle();
    assert.deepEqual([s.game.balance(42), await bank.balanceOf(42)], [700n, 300n]);
    const op = await call("GET", `/v1/op?id=${out.body.op.id}`);
    assert.deepEqual([op.body.state, op.body.settled, op.body.amount], ["done", true, "300"]);
    assert.deepEqual(await call("GET", "/v1/wallet?player=42").then((r) => r.body), { address: "kptr1player42", balance: "300", busy: false });

    // The game is told once that it is over.
    for (let i = 0; i < 50 && !s.ended.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(s.ended.map((e) => [e.id, e.kind, e.state, e.amount]), [[out.body.op.id, "out", "done", "300"]]);

    // Refusals are answers (200), not errors.
    assert.deepEqual((await call("POST", "/v1/out", { player: 42, amount: 5 })).body, { ok: false, refusal: "min" });
    assert.deepEqual((await call("POST", "/v1/out", { player: 42, amount: 501 })).body, { ok: false, refusal: "max" });
    assert.deepEqual((await call("POST", "/v1/out", { player: 42, amount: 301 })).body, { ok: false, refusal: "player-day" });
    assert.deepEqual((await call("POST", "/v1/in", { player: 42, amount: 301 })).body, { ok: false, refusal: "wallet" });
    assert.deepEqual((await call("POST", "/v1/out", { player: 43, amount: 100 })).body, { ok: false, refusal: "funds" });
    assert.deepEqual((await call("POST", "/v1/out", { player: 42, amount: "0" })).body, { ok: false, refusal: "amount" });

    const back = await call("POST", "/v1/in", { player: "42", amount: "100" });
    assert.equal(back.body.ok, true);
    await service.teller.idle();
    assert.deepEqual([s.game.balance(42), await bank.balanceOf(42)], [800n, 200n]);

    // What is not a request is refused before anything is touched.
    for (const bad of [{ player: 0, amount: 10 }, { player: 1.5, amount: 10 }, { player: -1, amount: 10 }, { player: "x", amount: 10 }, { player: 2 ** 31, amount: 10 }, { amount: 10 }, { player: 42 },
      { player: 42, amount: 1.5 }, { player: 42, amount: -5 }, { player: 42, amount: "1e3" }, { player: 42, amount: 2 ** 60 }, { player: 42, amount: null }, { player: 42, amount: " 10" }, "[]", "nonsense", '"text"'])
      assert.equal((await call("POST", "/v1/out", bad)).status, 400, `accepted ${JSON.stringify(bad)}`);
    assert.equal((await call("POST", "/v1/out", "x".repeat(20000))).status, 413);
    assert.equal((await call("GET", "/v1/wallet")).status, 400);
    assert.equal((await call("GET", "/v1/op?id=999")).status, 404);
    assert.equal((await call("GET", "/v1/op?id=1%20OR%201=1")).status, 404);
    assert.equal((await call("GET", "/v1/nothing")).status, 404);
    assert.equal((await call("GET", "/v1/out")).status, 404);
    assert.deepEqual([s.game.balance(42), await bank.balanceOf(42), (await store.open()).length], [800n, 200n, 0]);

    // The game's server is away when the player asks: the operation is accepted and waits; nothing is minted meanwhile.
    s.force((path) => (path === "debit" ? { status: 503, body: "{}" } : undefined));
    const waiting = await call("POST", "/v1/out", { player: 42, amount: 50 });
    assert.deepEqual([waiting.body.ok, waiting.body.pending, waiting.body.op.state], [true, true, "new"]);
    assert.equal((await call("GET", "/v1/open?player=42")).body.ops.length, 1);
    assert.equal((await call("GET", "/v1/wallet?player=42")).body.busy, true);
    assert.deepEqual((await call("POST", "/v1/out", { player: 42, amount: 50 })).body, { ok: false, refusal: "busy" });
    assert.equal(await bank.balanceOf(42), 200n);
    s.force(undefined);

    // The network is away: the service says "ask again" and does nothing.
    bank.down = true;
    assert.equal((await call("POST", "/v1/in", { player: 44, amount: 20 })).status, 503);
    assert.equal((await call("GET", "/v1/status")).body.connected, false);
    bank.down = false;

    const status = await call("GET", "/v1/status");
    assert.deepEqual([status.body.connected, status.body.locked, status.body.teller, status.body.chain, status.body.gas, status.body.open], [true, null, true, "fake-1:AAAA", "100000000", 1]);
    assert.deepEqual((await call("GET", "/v1/owed")).body, { from: "fake-1:AAAA", owed: [{ player: 42, amount: "200" }] });
    assert.equal((await call("POST", "/v1/move-to-new-network", {})).status, 400);
    // Nothing to move: the network is the one the store is bound to. Safe to ask, changes nothing.
    assert.deepEqual((await call("POST", "/v1/move-to-new-network", { from: "fake-1:AAAA" })).body, { players: 0, amount: "0" });
    assert.equal(await bank.balanceOf(42), 200n);
  } finally { await service.close(); await s.close(); store.close(); }
});

test("the service brings back the wallets after the network was started anew, on the owner's word only", async () => {
  const s = await gameServer(), bank = new FakeBank(), store = await SqliteStore.open(":memory:");
  const service = await serve({ bank, store, token: TOKEN, game: s.url, port: 0, sweepMs: 0, log: () => {} });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${service.port}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    s.game.fund(7, 1000n);
    await call("POST", "/v1/out", { player: 7, amount: 400 }); await service.teller.idle();
    bank.restart("fake-1:BBBB");
    const status = await call("GET", "/v1/status");
    assert.match(status.body.locked, /fake-1:AAAA/);
    assert.deepEqual((await call("POST", "/v1/out", { player: 7, amount: 10 })).body, { ok: false, refusal: "locked" });
    assert.equal(await bank.balanceOf(7), 0n);
    assert.equal((await call("POST", "/v1/move-to-new-network", { from: "fake-1:WRONG" })).status, 409);
    const moved = await call("POST", "/v1/move-to-new-network", { from: "fake-1:AAAA" });
    assert.deepEqual(moved.body, { players: 1, amount: "400" });
    await service.teller.idle();
    assert.deepEqual([s.game.balance(7), await bank.balanceOf(7)], [600n, 400n]);
  } finally { await service.close(); await s.close(); store.close(); }
});

test("a short token is refused, and the service does not start", async () => {
  await assert.rejects(serve({ bank: new FakeBank(), store: new MemoryStore(), token: "short", game: "http://127.0.0.1:1", port: 0 }), /token/);
});

test("the limits file: read again while running; a file that can not be understood pauses, it does not lift the limits", async () => {
  let text: string | null = "{}";
  const said: string[] = [];
  const read = async () => { if (text === null) throw Object.assign(new Error("no file"), { code: "ENOENT" }); if (text === "EACCES") throw Object.assign(new Error("denied"), { code: "EACCES" }); return text; };
  const limits = fileLimits("limits.json", { max: 500n, perDay: 10_000n, perMinute: 3 }, { everyMs: 0, read, log: (m) => said.push(m) });
  assert.deepEqual(await limits(), { paused: undefined, min: undefined, max: 500n, perPlayerDay: undefined, perDay: 10_000n, perMinute: 3 });
  text = '{"paused": true, "max": "100000000000000000000", "perMinute": 1}';
  assert.deepEqual(await limits(), { paused: true, min: undefined, max: 100000000000000000000n, perPlayerDay: undefined, perDay: 10_000n, perMinute: 1 });
  text = null;
  assert.equal((await limits()).paused, undefined);
  for (const broken of ["{", "[]", '{"max": -1}', '{"max": 0}', '{"max": "lots"}', '{"perDay": 1.5}', '{"paused": "no"}', "EACCES", "null"]) {
    text = broken;
    const l = await limits();
    assert.deepEqual([l.paused, l.max, l.perDay], [true, 500n, 10_000n], `the file ${broken} did not pause`);
  }
  assert.ok(said.length >= 1 && said.every((m) => /paused/.test(m)));
  text = "{}";
  assert.equal((await limits()).paused, undefined);
  assert.equal((await fileLimits(undefined, { max: 5n })()).max, 5n);
});
