# Kaptra Game Currency

Give your game its own currency in about ten minutes: players earn coins for
playing, spend them in your shop, and the balances live on the Kaptra network,
so they are real, can't be duplicated, and survive reinstalls.

| Piece | For | Folder |
|---|---|---|
| **kaptra-game-server** | the small server your game talks to (Node 20+) | [`server/`](server/) |
| **Godot 4 plugin** | `Kaptra` autoload + `KaptraBalanceLabel` | [`godot/addons/kaptra/`](godot/addons/kaptra/) |
| **Unity package** | `KaptraClient` + `KaptraBalanceText` (Unity 2022.3+, WebGL ok) | [`unity/com.kaptra.currency/`](unity/com.kaptra.currency/) |
| **Web client** | one script for HTML5 games (itch.io, Phaser, PixiJS) | [`web/kaptra-game.js`](web/kaptra-game.js) |

## How it fits together

```
 game (Godot / Unity / web)          your server                      Kaptra network
 ─────────────────────────          ───────────────────────          ──────────────
 Kaptra.earn("level_complete") ──►  kaptra-game-server      ──tx──►  GOLD balances
 Kaptra.buy("extra_life")           · checks kaptra-game.json         (one wallet per
 Kaptra.balance()                   · holds the studio key            player)
   holds only a session token       · pays network fees
```

* **The game never holds a key or a secret.** It only has the player's session
  token. Everything that decides money (how much a reward pays, what an item
  costs, how often) lives in `kaptra-game.json` on your server, so a player who
  edits the game can't print coins.
* **The studio key stays on your server**, in `.env`. Each player gets their own
  wallet on the network, derived from the studio key; the server signs for them.
  Players need no wallet app, no seed phrase and no KPTR: the studio wallet pays
  their network fees (a fee allowance of 1 KPTR each by default, renewed when it runs out).
* **Rewards are batched**: claims that arrive together go into one transaction.
* **Optional withdrawals** (`allowWithdraw`): a player can send coins to their
  own Kaptra wallet. Off by default, so the economy stays inside the game until
  you decide otherwise.

## Quick start (10 minutes)

**1. Server** (any machine with Node 20+: a $5 VPS, Railway, Fly.io, your PC for testing)

```bash
mkdir my-game-server && cd my-game-server
npx kaptra-game-server init
#  -> prints your studio wallet address, writes .env (secrets) and kaptra-game.json (rules)
```

Put **110 KPTR** on that address (creating a currency costs $10, paid in KPTR: 100 KPTR while KPTR has no market price; the rest
pays network fees for a long time; on the testnet use the faucet at kaptra.xyz). Then:

```bash
npx kaptra-game-server create-currency --symbol GOLD --name "Gold" --supply 1000000
npx kaptra-game-server start
#  -> Kaptra game server: GOLD on kaptra-testnet-1, http://localhost:8787
```

Open http://localhost:8787 for a test page with your rewards and items.

**2. Rules**: edit `kaptra-game.json` and restart:

```json
{
  "rewards": {
    "level_complete": { "amount": "10", "cooldownSec": 30, "perDay": 30 },
    "daily_bonus":    { "amount": "25", "perDay": 1 }
  },
  "items": {
    "extra_life":  { "price": "15",  "title": "Extra life" },
    "golden_skin": { "price": "100", "title": "Golden skin" }
  },
  "playerDailyEarnCap": "500",
  "totalDailyEarnCap": "50000"
}
```

**3. Game**

*Godot 4*: copy `addons/kaptra` into your project, enable **Kaptra Game Currency**
in Project Settings → Plugins, set `kaptra/server_url`, then:

```gdscript
func _ready():
    await Kaptra.login_guest()
    Kaptra.balance_changed.connect(func(b): $Coins.text = b)

func _on_level_finished():
    var r = await Kaptra.earn("level_complete")
    if not r.ok: print(r.message)
```

*Unity*: Package Manager → Add package from git URL →
`https://github.com/kaptra-xyz/kaptra.git?path=games/unity/com.kaptra.currency`, then:

```csharp
var kaptra = KaptraClient.Init("https://your-server");
kaptra.BalanceChanged += b => coins.text = b;
await kaptra.LoginGuest();
var r = await kaptra.Buy("extra_life");
if (!r.Ok) Debug.Log(r.Message);
```

*Web*: `<script src="https://your-server/kaptra-game.js"></script>`, then
`const k = new KaptraGame({ server: "https://your-server" }); await k.loginGuest(); await k.earn("level_complete");`

## Logging players in

* **Guest** (default, no accounts): the plugin makes a random device id and keeps
  it on the device. Simple; losing the device loses the account.
* **Your own accounts**: set `"guestLogin": false`. After your backend logs a player
  in, it asks the game server for a token and gives it to the game:
  ```bash
  curl -X POST https://your-server/v1/session \
    -H "Authorization: Bearer $KAPTRA_SERVER_SECRET" -d '{"playerId":"user-42"}'
  # -> {"token":"…"}   game: Kaptra.use_token(token) / kaptra.UseToken(token)
  ```

## Cheating and limits

A game client can always be modified, so treat every `earn` as "the player says
they did it". The server limits what that can be worth: per-reward cooldown and
daily count, a per-player daily cap, a game-wide daily cap, and a limit on new
guest accounts per IP. For rewards that must be proven (PvP wins, purchases with
real money) call `POST /v1/admin/grant` from **your** backend after you've checked
it: it needs the server secret and is never callable from the game.

## HTTP API

All bodies are JSON. Player calls send `Authorization: Bearer <session token>`;
admin calls send `Authorization: Bearer <KAPTRA_SERVER_SECRET>`.
Errors: `{"error": "<code>", "message": "<text>"}` with a 4xx/5xx status.

| Call | Who | Body → answer |
|---|---|---|
| `GET /v1/info` | anyone | currency, symbol, decimals, rewards, items |
| `POST /v1/session/guest` | game | `{deviceId}` (16–128 of `A-Za-z0-9_-`) → `{token, player, address}` |
| `POST /v1/session` | your backend | `{playerId, ttlSec?}` → `{token, player, address}` |
| `GET /v1/balance` | player | → `{balance, confirmed, pending, symbol, address}` |
| `POST /v1/earn` | player | `{reward}` → `{tx, amount, balance}`; errors `cooldown`, `daily_limit`, `player_cap`, `game_cap` |
| `POST /v1/buy` | player | `{item}` → `{tx, amount, balance, item}`; error `not_enough` |
| `POST /v1/spend` | player | `{amount, reason?}` → `{tx, amount, balance}` |
| `POST /v1/withdraw` | player | `{to, amount}` (only with `allowWithdraw`) |
| `POST /v1/admin/grant` | your backend | `{playerId, amount, reason?}` |
| `GET /v1/admin/balance?playerId=` | your backend | a player's balance |
| `GET /v1/admin/stats` | your backend | players, studio balances, paid out today |

## Server commands

```
kaptra-game-server init               studio wallet (.env) + example kaptra-game.json
kaptra-game-server address            studio wallet address
kaptra-game-server create-currency    --symbol GOLD --name "Gold" --supply 1000000 [--decimals 2] [--max-supply N] [--uri https://…]
kaptra-game-server mint <amount>      more coins into the studio wallet
kaptra-game-server status             KPTR and currency left in the studio wallet
kaptra-game-server start              run (default)
```

Back up `.env`: its 24 words hold the studio wallet **and every player's wallet**.
Players' data (who is who) is in `kaptra-data/players.json`; back it up too.

## Where games can ship

Use it in web games (itch.io, your site, Poki-style portals), mobile and desktop
builds outside Steam. **Steam does not allow games that use blockchain tokens**;
for a Steam build, leave the currency out or keep it off-chain.

## Testing locally

`./scripts/single-node.sh` in one terminal, `./scripts/game-demo.sh` in another
(with `GODOT=/path/to/godot` it also runs the Godot example headless).
