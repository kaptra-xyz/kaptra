# Kaptra game client for the web

One file, no build step, no dependencies: `kaptra-game.js`. Your kaptra-game-server
also serves it at `/kaptra-game.js`.

```html
<script src="https://your-server/kaptra-game.js"></script>
<script>
  const kaptra = new KaptraGame({ server: "https://your-server" });
  kaptra.onBalance((b) => (document.getElementById("coins").textContent = b));
  await kaptra.loginGuest();
  await kaptra.earn("level_complete");
  try { await kaptra.buy("extra_life"); } catch (e) { alert(e.message); } // e.code: "not_enough", …
</script>
```

Methods (all return Promises): `loadInfo()`, `loginGuest()`, `useToken(token)`,
`balance()`, `earn(reward)`, `buy(item)`, `spend(amount, reason)`,
`withdraw(address, amount)`, `logout()`. See [games/README.md](../README.md).
