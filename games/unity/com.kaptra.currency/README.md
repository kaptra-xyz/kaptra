# Kaptra Game Currency for Unity

Player balances, rewards and an item shop, backed by the Kaptra network.
The package talks to your `kaptra-game-server`; the game holds no keys.
Unity 2022.3 or newer; works in WebGL, Android, iOS and desktop builds.

**Install**: Window → Package Manager → + → Add package from git URL:
`https://github.com/kaptra-xyz/kaptra.git?path=games/unity/com.kaptra.currency`

```csharp
using Kaptra;

async void Start()
{
    var kaptra = KaptraClient.Init("https://your-server");
    kaptra.BalanceChanged += b => coinsText.text = b;
    await kaptra.LoadInfo();
    await kaptra.LoginGuest();               // remembers the player on this device
}

async void OnLevelFinished()
{
    var r = await KaptraClient.Default.Earn("level_complete");
    if (!r.Ok) Debug.Log(r.Message);         // r.Error: "cooldown", "daily_limit", …
}
```

Add **KaptraBalanceText** to any object and point its *On Balance Text* event at a Text or TextMeshPro `text` to always show "120 GOLD".
Sample: Package Manager → Kaptra Game Currency → Samples → **Clicker**; drop
`KaptraClickerExample` on a GameObject in an empty scene and press Play.

Methods (all `Task<KaptraResult>`): `LoadInfo`, `LoginGuest`, `UseToken`, `Balance`,
`Earn`, `Buy`, `Spend`, `Withdraw`; `Logout()`. Events: `BalanceChanged`, `RequestFailed`.
Server setup and rules: https://github.com/kaptra-xyz/kaptra/tree/main/games
