# Kaptra Game Currency: documentation

Version 0.1.1 · Unity 2022.3 or newer · Windows, macOS, Linux, Android, iOS, WebGL

Kaptra Game Currency gives your game its own currency: players earn coins for
playing and spend them in your shop. Balances are kept on the Kaptra network,
so they can't be duplicated, survive reinstalls and are the same on every device
the player logs in from.

## What you need besides this package

1. **kaptra-game-server**: a small free server (Node.js 20+, published on npm) that
   your game talks to. It holds your studio key and decides what rewards pay and
   what items cost. You run it yourself: on a $5 VPS, a free tier of Railway or
   Fly.io, or your own PC while testing.
2. **KPTR for network fees**: creating your currency costs **$10** once, paid in KPTR (**100 KPTR** while KPTR has no market price);
   after that the studio wallet pays a tiny fee per transaction (about 0.0004 KPTR).
   On the Kaptra testnet, KPTR is free from the faucet at https://kaptra.xyz.

There is no account to sign up for, no subscription and no Kaptra fee on your
players' transactions.

## 1. Start the server (5 minutes)

```bash
mkdir my-game-server && cd my-game-server
npx kaptra-game-server init
```

This prints your studio wallet address and writes two files:

* `.env`: your secrets (24-word studio key and the server secret). Keep this
  file only on the server. Never put it in your Unity project or in git.
* `kaptra-game.json`: the rules of your economy.

Send 110 KPTR to the studio address, then:

```bash
npx kaptra-game-server create-currency --symbol GOLD --name "Gold" --supply 1000000
npx kaptra-game-server start
```

Open http://localhost:8787 in a browser: a test page lets you earn and buy with
your rules before you touch Unity.

## 2. Set the rules

`kaptra-game.json`:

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
  "totalDailyEarnCap": "50000",
  "guestLogin": true,
  "allowWithdraw": false
}
```

Restart the server after editing. Amounts are strings in whole coins ("12.5" is fine).

## 3. Use it in Unity

Try the sample first: open `Samples/Clicker/Clicker.unity`, select the
*Kaptra Clicker* object, set **Server Url** (default `http://localhost:8787`)
and press Play.

In your own code:

```csharp
using Kaptra;

public class Shop : MonoBehaviour
{
    async void Start()
    {
        var kaptra = KaptraClient.Init("https://your-server.example.com");
        kaptra.BalanceChanged += b => Debug.Log("Balance: " + b);
        await kaptra.LoadInfo();      // currency symbol, rewards, items
        await kaptra.LoginGuest();    // remembers the player on this device
    }

    public async void OnLevelFinished()
    {
        var r = await KaptraClient.Default.Earn("level_complete");
        if (!r.Ok) Debug.Log(r.Message);    // r.Error: "cooldown", "daily_limit", ...
    }

    public async void BuyExtraLife()
    {
        var r = await KaptraClient.Default.Buy("extra_life");
        if (r.Ok) lives++;
        else if (r.Error == "not_enough") ShowNotEnoughCoins();
    }
}
```

### Showing the balance

Add the **Kaptra Balance Text** component to any object. In its *On Balance Text*
event, add your Text or TextMeshPro object and choose `text` from the *Dynamic
string* section. It updates by itself, e.g. "120 GOLD".

### API

`KaptraClient` (all calls return `Task<KaptraResult>`; call them from the main thread):

| Method | What it does |
|---|---|
| `KaptraClient.Init(url)` / `KaptraClient.Default` | create / get the shared client |
| `LoadInfo()` | currency name, symbol, decimals, rewards and items |
| `LoginGuest()` | log in as a guest tied to this device |
| `UseToken(token)` | log in with a token from your own backend (see below) |
| `Balance()` | current balance |
| `Earn(reward)` | claim a reward from kaptra-game.json |
| `Buy(item)` | buy an item from kaptra-game.json |
| `Spend(amount, reason)` | pay the studio any amount |
| `Withdraw(address, amount)` | send coins to the player's own Kaptra wallet (if allowed) |
| `Logout()` | forget the session |

Events: `BalanceChanged(string balance)`, `RequestFailed(string code, string message)`.

`KaptraResult`: `Ok`, `Error` (code), `Message`, `Balance`, `Amount`, `Tx`
(transaction hash), `Get(key)`, `GetObject(key)`, `Data` (all fields).

Error codes: `network`, `no_session`, `cooldown`, `daily_limit`, `player_cap`,
`game_cap`, `not_enough`, `unknown_reward`, `unknown_item`, `withdraw_off`,
`too_many_guests`, `slow_down`.

## Security

* **The game build holds no keys and no secrets**, only the player's session
  token (saved in PlayerPrefs). Your studio key stays in `.env` on your server.
* **Prices and rewards are decided by the server**, so a player who modifies the
  game can't change them. A modified game can still *claim* rewards, so every
  reward has a cooldown and a daily limit, each player has a daily cap, the whole
  game has a daily cap, and new guest accounts per IP are limited.
* For rewards that must be proven (PvP wins, real-money purchases), check them on
  your own backend and pay from there:
  `POST /v1/admin/grant {"playerId": "...", "amount": "50"}` with header
  `Authorization: Bearer <KAPTRA_SERVER_SECRET>`. Never call this from the game.
* **Players with accounts**: set `"guestLogin": false`. Your backend logs the
  player in, calls `POST /v1/session {"playerId": "user-42"}` with the server
  secret and gives the returned token to the game: `kaptra.UseToken(token)`.
* Back up `.env` (it controls the studio wallet and every player's wallet) and
  `kaptra-data/players.json`.

## Platforms and stores

Works on every platform Unity's `UnityWebRequest` supports, including WebGL
(set `"cors"` in kaptra-game.json to your game's web address, or `["*"]`).

**Steam does not allow games that use blockchain-based items or currencies.**
For a Steam build, leave this package out or keep the currency off-chain. Web
(itch.io and portals), mobile and other desktop stores are fine; check each
store's rules for in-game currencies.

## Support

https://kaptra.xyz
