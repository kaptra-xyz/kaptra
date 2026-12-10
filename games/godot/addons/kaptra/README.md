# Kaptra Game Currency for Godot 4

Player balances, rewards and an item shop, backed by the Kaptra network.
The plugin talks to your `kaptra-game-server`; the game holds no keys.

1. Copy `addons/kaptra` into your project and enable **Kaptra Game Currency**
   in Project → Project Settings → Plugins. It adds the `Kaptra` autoload.
2. Set **kaptra/server_url** in Project Settings (General, enable Advanced Settings).
3. Use it:

```gdscript
func _ready():
    await Kaptra.login_guest()              # remembers the player on this device

func _on_level_finished():
    var r = await Kaptra.earn("level_complete")
    if r.ok:
        print("+", r.amount, " now ", r.balance)
    else:
        print(r.message)                     # r.error: "cooldown", "daily_limit", …

func _on_buy_pressed():
    var r = await Kaptra.buy("extra_life")
    if r.ok: lives += 1
```

Add a `KaptraBalanceLabel` node anywhere to show "120 GOLD", always up to date.

Functions: `load_info()`, `login_guest()`, `use_token(token)`, `balance()`,
`earn(reward)`, `buy(item)`, `spend(amount, reason)`, `withdraw(address, amount)`, `logout()`.
Signals: `balance_changed(balance)`, `logged_in(player)`, `request_failed(code, message)`.

The example scene `example/main.tscn` is a tiny clicker. Server setup and rules:
https://github.com/kaptra-xyz/kaptra/tree/main/games
