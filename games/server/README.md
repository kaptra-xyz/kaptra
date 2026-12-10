# kaptra-game-server

In-game currency for indie games on the [Kaptra](https://kaptra.xyz) network: a
small server that holds the studio key, pays rewards, sells items and keeps
players' balances. Engine plugins for Godot, Unity and the web talk to it.

```bash
npx kaptra-game-server init
npx kaptra-game-server create-currency --symbol GOLD --name "Gold" --supply 1000000
npx kaptra-game-server start
```

Full guide, rules format and HTTP API: [games/README.md](https://github.com/kaptra-xyz/kaptra/tree/main/games).

Run it with Docker:

```bash
docker build -t kaptra-game-server .
docker run -d -p 8787:8787 -v $PWD:/data kaptra-game-server   # .env and kaptra-game.json in $PWD
```
