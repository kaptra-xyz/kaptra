# kaptra-game

Kaptra for games. Your game's currency lives on the Kaptra network, every player has a wallet there, and the player never installs a wallet app, never sees a seed phrase and never pays a network fee.

Русская версия: [README.ru.md](README.ru.md)

It has four parts. Take only what you need.

| Part | What it does | File |
|---|---|---|
| **Bank** | Creates the currency, mints it to a player's wallet, burns it back. A wallet for every player from one secret. | `kaptra-game` |
| **Teller** | Moves money between the balance in your game and the wallet **exactly once**, through crashes, timeouts and several server processes. Daily limits, pause, health status. | `kaptra-game/teller` |
| **Service** | The teller as a small HTTP service, for a game whose server is not Node: C#, Go, Python, anything. Keeps its records in one file. | `kaptra-teller`, `kaptra-game/serve` |
| **Checks** | A fake network with failures you switch on, and a set of scenarios that prove your own database code loses and doubles nothing. | `kaptra-game/fake`, `kaptra-game/conformance` |

Status: works on the Kaptra test network. The test network can be started anew; see [When the test network is started anew](#when-the-test-network-is-started-anew).

## Connect in an hour

You need Node 22.18 or newer on the game's server and a database the server already uses. If the server is not Node, go to [A game that is not Node](#a-game-that-is-not-node).

**1. Install**

```bash
npm install kaptra-game
```

(Or copy `src/index.ts` and `src/teller.ts` into your server. Each is one file; `teller.ts` imports nothing.)

**2. Make the game's secret words, once**

```bash
node -e 'import("kaptra-game").then(m => console.log(m.newGameMnemonic()))'
```

Keep them like a database password: see [Keeping the secret](#keeping-the-secret).

**3. Give the game's address some KPTR**

Creating a currency costs $10, paid in KPTR (100 KPTR while KPTR has no market price), and the game pays the network fees of its players: about 0.0005 KPTR for an operation. On the test network KPTR is free from the faucet. The address is `bank.address` (step 4 prints it).

**4. Connect**

```ts
import { GameBank } from "kaptra-game";
import { Teller } from "kaptra-game/teller";
import { PgStore } from "kaptra-game/pg";

const bank = await GameBank.connect({
  rpc: process.env.KAPTRA_RPC,          // a Kaptra node, e.g. https://rpc.kaptra.xyz
  mnemonic: process.env.KAPTRA_WORDS,   // the secret words of step 2
  currency: { subdenom: "gold", name: "My Game Gold", symbol: "MGGOLD", maxSupply: 1_000_000_000 },
});
console.log("the game is", bank.address);
await bank.ready();                     // creates the currency the first time, does nothing after

const store = new PgStore((sql, params) => pool.query(sql, params));   // your pg pool
await store.migrate();                  // two small tables, or run sql/001_kaptra_game.sql yourself

const teller = await Teller.open({
  bank, store,
  teller: true,                         // see "Several server processes"
  game: { debit, credit },              // step 5
  limits: () => ({ min: 100, max: 100_000, perPlayerDay: 500_000, perDay: 50_000_000 }),
  onEnd: (op) => tellThePlayer(op),     // op.kind "out" | "in", op.state "done" | "undone"
});
```

**5. Write two functions over your own database**

This is the only part that is yours, and the only place where money can go wrong, so both rules matter.

```ts
// Take `amount` from the player's balance in the game.
//   true   it is taken (now, or by an earlier call with the same opId)
//   false  the player has less: the operation is dropped
//   throw  "I can not say now, ask later": the operation waits and you are asked again
// Called again with the same opId it must change nothing and answer the same.
async function debit(player, amount, opId) { ... }

// Give `amount` to the player's balance in the game. why: "in" (came from the wallet) or "undo" (an out that did not happen).
// Called again with the same opId it must change nothing. Throwing means "ask later".
async function credit(player, amount, opId, why) { ... }
```

If your balances are in the same PostgreSQL database, make the debit stronger: inside the transaction that takes the amount, also run `holdSql()` from `kaptra-game/pg` with the operation's id. The balance and the operation then change together or not at all.

The usual way: your table of balance changes has a unique column for the operation's reference. Write the change and the new balance in one transaction with `ON CONFLICT DO NOTHING` on that column; a second call finds the row and stops.

**6. Use it**

```ts
const a = await teller.out(playerId, 500);   // out of the game into the wallet
if (!a.ok) show(a.refusal);                  // "funds", "max", "player-day", "busy", "paused", ...
await teller.in(playerId, 200);              // from the wallet back into the game
const w = await teller.wallet(playerId);     // { address, balance, busy }
```

`out` and `in` return as soon as the operation is accepted. If the answer has `pending: true`, your debit could not answer yet and the operation goes on by itself once it can: tell the player "in progress", not "failed". The end comes through `onEnd`, usually within a few seconds. A player is any whole number from 1 that you already have: the account's id in your database.

**7. Prove your two functions are right**

```ts
import { conformance } from "kaptra-game/conformance";

await conformance(async () => {
  await emptyTestDatabase();
  return { store, game: { debit, credit }, fund: (player, amount) => ..., balance: (player) => ... };
});
```

It runs 35 scenarios on a fake network (a crash after sending, a lost transaction, an answer that timed out, a credit that fails half-way, two processes at once, a network started anew) and after each one counts the money. It throws if a coin is lost or doubled. Put it in your tests and do not ship while it fails.

## What the game must do itself

- **`debit` and `credit` that are safe to repeat** (step 5). The teller calls them at least once; "exactly once" is their being safe to repeat.
- **Keep the secret words** secret and backed up.
- **Set the limits.** The defaults limit nothing but six operations a minute for a player.
- **Tell the player** what happened (`onEnd`) and why a request was refused.
- **Decide the economy**: what the currency is given for and how much. The network does not look into it.

## How the teller keeps money whole

Your game's balance and the wallet are two ledgers, and nothing writes to both at once. The teller moves an amount in steps, each of which is one guarded write to the store, and saves what it needs before every step that can fail.

| State | Out (game → wallet) | In (wallet → game) |
|---|---|---|
| `new` | created; the game is asked to debit | created |
| `held` | the amount is out of the game's balance | nothing taken yet |
| `signed` | the transaction's hash and its last possible block are saved, then it is sent | the same |
| `done` | minted to the wallet | burned from the wallet; the game is asked to credit |
| `undone` | did not happen; the game is asked to credit the amount back | did not happen; nothing changed |

Every transaction is signed with a last block after which the network will never include it. So the question "did it happen?" always gets a certain answer: yes, refused, or never will. An out is returned to the player only on a certain "no". A sweep every few seconds asks about everything unfinished, so an operation interrupted by a crash is ended by whichever process starts next.

## Several server processes

Two processes that sign with the same key spoil each other's transactions. Give `teller: true` to exactly one process. The others open a `Teller` with `teller: false` on the same store: they take requests (`out`, `in`, `wallet`), and the teller process picks the operations up within `sweepMs` (3 seconds by default). If the teller process has not been seen for `giveUpSec` (120 seconds by default), operations nobody signed are returned to the players.

If two processes sign by mistake, nothing is lost: an operation is claimed by one guarded write, and a transaction the node refuses for a stale sequence number is signed again after the next block. It is only slower.

Only the teller process needs the secret words. The others connect with the watch key, which shows every player's address and balance and can not move a coin:

```ts
// in the teller process, once: publish bank.watchKey to the others (a config value, a row in the database)
// in every other process:
import { WatchBank } from "kaptra-game";
const bank = await WatchBank.connect({ rpc, watchKey });
const teller = await Teller.open({ bank, store, game: { debit, credit }, teller: false });
```

The watch key is not a secret that moves money, but do not publish it: it shows which wallets are your players', and together with the private key of any one player it would give away all of them.

## Limits and the pause

`limits` is called for every request, so read it from wherever you can change without a deploy (a row in the database, a config service).

| Limit | Meaning |
|---|---|
| `paused` | No new operations. Those begun are still brought to their end. |
| `min`, `max` | The least and the most of one operation. |
| `perPlayerDay` | The most one player takes out in 24 hours. |
| `perDay` | The most the whole game lets out in 24 hours. |
| `perMinute` | Operations of one player in a minute (default 6). |

`perDay` and the currency's `maxSupply` are there for the day your game has a bug that multiplies its money: the network gets at most that much of it. `maxSupply` is set when the currency is created and the network itself enforces it. The limits and "one operation of a player at a time" are checked by the store together with the creation of the operation, in one indivisible step, so a burst of requests at the same instant can not slip past them.

Refusals: `paused`, `locked`, `amount`, `min`, `max`, `busy` (the player has an operation going), `rate`, `player-day`, `game-day`, `funds` (not enough in the game), `wallet` (not enough in the wallet).

## Health

```ts
const s = await teller.status();
// { connected, locked, warning, paused, teller, tellerSeenSec, chain, height, gas, lowGas, open, oldestSec }
```

Put it in your health endpoint; `status(5000)` gives an answer up to five seconds old without asking the network again. Watch `lowGas` (the game is running out of KPTR for fees; when it runs out, nothing moves), `locked`, and `tellerSeenSec` or `oldestSec` growing (the teller process is not running).

`teller.wallet(player)` asks the network every time. Cache its answer for a few seconds and limit how often a player can ask.

## Keeping the secret

Whoever has the words can mint your currency and move every player's wallet.

- Give them to the server as an environment variable or through a secrets manager. Not in the repository, not in a config file that is committed, not in a chat.
- Only the teller process needs them; the other processes take the watch key (see [Several server processes](#several-server-processes)).
- Keep a copy offline. Without the words the wallets can not be opened by anyone.
- The library never writes the words to a log or into an error's text.
- Two secrets are safer than one: `mnemonic` for the game's key (mints, pays fees) and `playersMnemonic` for the players' wallets. A leak of one does not give away the other. Choose before the first player has a wallet: changing it later changes every wallet's address.

## When the test network is started anew

A test network may be reset: same name, empty ledger. The teller remembers which network its operations belong to (the chain id and the hash of the first block). If the node turns out to be of another network, the teller locks: it accepts nothing, ends nothing and returns nothing, and says so in the log and in `status().locked`. Without this a reset network would answer "that transaction never happened" about transfers that did happen, and money would be doubled.

Once you know the old network is gone for good, the game's owner runs, by hand:

```ts
const old = await store.identity();
console.log(await teller.owed());            // what every player had in the wallet, by the store's records
await teller.moveToNewNetwork(old);          // binds the store to the new network and mints those amounts again
```

It restores what went out through the teller minus what came back. It does not know what players sent to each other on the old network.

## A game that is not Node

A game whose server is written in C#, Go, Python or anything else runs the teller as a small service beside it and talks to it over HTTP. It is the same teller with the same guarantees; your two functions become two HTTP handlers of your server. A complete game server in Python, standard library only: [examples/python/game_server.py](examples/python/game_server.py).

```
player  ->  your game server  --POST /v1/out-->  kaptra-teller  -->  Kaptra
            your game server  <--POST /debit, /credit, /end--  kaptra-teller
```

**1. Start the service** (Node 22.18 or newer on that machine; nothing else to install, the operations are kept in one file)

```bash
npx kaptra-teller words     # the game's secret words, once
npx kaptra-teller token     # the secret your server and the service share
```

```bash
KAPTRA_RPC=https://rpc.kaptra.xyz KAPTRA_WORDS="..." KAPTRA_TOKEN=... \
KAPTRA_GAME_URL=http://127.0.0.1:9000/kaptra KAPTRA_SYMBOL=MGGOLD KAPTRA_COIN_NAME="My Game Gold" \
KAPTRA_PER_DAY=50000000 npx kaptra-teller
```

It prints the game's address; fund it as in step 3 above (100 KPTR for the currency, the rest for fees) and start it again. `npx kaptra-teller --help` lists every setting.

**2. Write three handlers in your server**, under the address you gave as `KAPTRA_GAME_URL`. Check that the request carries `Authorization: Bearer <token>`: whoever can call `credit` can print your game's money.

| The service calls | Body | You answer |
|---|---|---|
| `POST /debit` | `{"op": "17", "player": 42, "amount": "500"}` | `{"ok": true}` taken (now or by an earlier call with the same `op`), `{"ok": false}` the player has less |
| `POST /credit` | `{"op": "17", "player": 42, "amount": "500", "why": "in"}` (`"undo"`: an out that did not happen) | `{"ok": true}` |
| `POST /end` | the operation: `id`, `kind`, `player`, `amount`, `state` (`done` or `undone`) | anything; told once, to show the player the result |

The two rules of step 5 hold here as they do in Node: called again with the same `op`, `debit` and `credit` change nothing and answer the same. Any answer that is not exactly `{"ok": true}` or `{"ok": false}` (an error, a timeout, a page of HTML) means "ask me later": the operation waits and you are asked again. Amounts are text, because JSON numbers lose large ones.

**3. Call the service from your server**, with the same token, after your server has checked who the player is.

| Request | Answer |
|---|---|
| `POST /v1/out {"player": 42, "amount": 500}` | `{"ok": true, "op": {...}, "pending": false}` or `{"ok": false, "refusal": "funds"}` |
| `POST /v1/in {"player": 42, "amount": 200}` | the same |
| `GET /v1/wallet?player=42` | `{"address": "kptr1...", "balance": "300", "busy": false}` |
| `GET /v1/op?id=17` | the operation; `state` `done` or `undone` and `settled: true` mean it is over |
| `GET /v1/open?player=42` | the player's operations that are not over |
| `GET /v1/status` | as [Health](#health) |
| `GET /health` | `{"ok": true}`, the only address that needs no token |

A refusal is an answer (status 200), not an error. 400: the request is malformed. 401: the token. 503: the network or the store did not answer; nothing was done that is not written down, ask again. If your request to `/v1/out` timed out and you do not know whether it was taken, ask `GET /v1/open?player=`: a player has at most one operation at a time.

The service calls your `debit` before it answers `/v1/out`. Do not hold a lock on the player in your server while you wait for that answer.

**Limits** come from `KAPTRA_MIN`, `KAPTRA_MAX`, `KAPTRA_PER_PLAYER_DAY`, `KAPTRA_PER_DAY`, `KAPTRA_PER_MINUTE`. To change them or pause without a restart, point `KAPTRA_LIMITS` at a JSON file, e.g. `{"paused": true}` or `{"max": "100000"}`; it is read again every five seconds. A file that can not be understood pauses new operations rather than lifting the limits.

**Where it must not be.** The service holds the secret words and listens on `127.0.0.1`. Do not open its port to the internet and do not let the game client talk to it: a plugin in a Godot or Unity build calls *your* server, and your server calls the service. Anything shipped inside the game can be read by any player.

**The store.** By default one SQLite file (`KAPTRA_DB`, default `./kaptra-teller.sqlite`): keep it on a disk that survives a restart and back it up; it is the record of what every player has in the wallet if the test network is started anew. One service process per file. `KAPTRA_DB=postgres://...` uses PostgreSQL instead (`npm install pg`). After the network was started anew: `GET /v1/owed`, then `POST /v1/move-to-new-network {"from": "<the old network, as /v1/owed gives it>"}`.

In a Node program the same service is `serve({ bank, store, token, game })` from `kaptra-game/serve`.

## The bank on its own

For tools, scripts and games that do their own bookkeeping.

```ts
await bank.payout(42, 500, { ref: "out:17" });   // mint 500 to player 42 (or to any kptr1... address)
await bank.charge(42, 200, { ref: "in:18" });    // burn 200 from player 42's wallet; the game pays the fee
await bank.send(42, 43, 50);                     // player 42 sends 50 to player 43, or to an address
await bank.payoutMany([{ to: 42, amount: 5 }, { to: 43, amount: 7 }]);   // one transaction, one fee
await bank.balanceOf(42);                        // 255n
await bank.walletOf(42);                         // "kptr1..."
await bank.gas();                                // ukptr the game has left for fees
```

| Method | Notes |
|---|---|
| `GameBank.connect(options)` | `rpc`, `mnemonic`, `currency { subdenom, name, symbol, decimals?, maxSupply?, description?, uri? }`, `playersMnemonic?`, `gasPrice?`, `playerGasAllowance?` |
| `ready()` | Creates the currency if it is not there. Returns its on-chain name `factory/<game address>/<subdenom>`. |
| `payout`, `charge`, `send`, `payoutMany` | Amounts are whole numbers of the smallest unit (`bigint`, `number` or text). `onSigned(hash, lastHeight)` is called before sending. |
| `outcome(hash, lastHeight)` | `done`, `failed`, `pending` or `expired` (never will be included). |
| `identity()` | `"<chain id>:<hash of block 1>"`. |

The symbol must be unique on the network and some are reserved (KPTR, USDT, BTC and the like).

## Testing your game without a network

```ts
import { FakeBank } from "kaptra-game/fake";

const bank = new FakeBank();
bank.next("lost");          // the next transaction is signed and never reaches a block
// ... your test ...
bank.advance(50);           // blocks pass
```

Modes: `ok`, `unsigned`, `failed`, `lost`, `landed` (included, but the answer timed out), `hang-lost`, `hang-landed` (the call never returns, as in a crash), `resign`. Also `bank.down = true`, `bank.restart(identity)`, `bank.give(player, amount)`.

`MemoryStore` (from `kaptra-game/teller`) is a store that forgets everything when the process stops: for tests only.

## Your own store

`SqliteStore` (`kaptra-game/sqlite`) keeps everything in one file with the SQLite built into Node: for one process, such as the teller service. `PgStore` takes a function `(sql, params) => Promise<{ rows }>`, so it works with `pg`, with PGlite and with your own query queue. For another database implement the `Store` interface of `teller.ts`: twelve methods, each one statement, each guarded by its `WHERE`. Then run `conformance` over it.

## What it does not do yet

- Exchange between the currencies of two games. Planned, together with the network.
- Plugins for Godot and Unity. The service above is what they would talk to, through the game's own server.
- Games with no server of their own: someone has to hold the secret, and a game client can not.
- Handing a wallet over to the player (their own seed phrase).

## Development

```bash
npm install
npm test                                   # type check, the 35 scenarios in memory, in PostgreSQL (PGlite), in SQLite and over HTTP
npm run build
./scripts/localnet.sh start 2 && node games/ts/e2e/localnet.mjs    # from the repository root: against a real local network
node games/ts/e2e/service.mjs                                      # the teller service with a game server in Python, same network
```

Licence: Apache-2.0.
