// The real bank must fit what the teller asks of a bank; this file only has to compile.
import { test } from "node:test";
import { GameBank, WatchBank, newGameMnemonic, watchKeyOf, watchedWallet } from "../src/index.ts";
import assert from "node:assert/strict";
import { Slip10, Slip10Curve, Bip39, EnglishMnemonic } from "@cosmjs/crypto";
import { DirectSecp256k1Wallet, makeCosmoshubPath } from "@cosmjs/proto-signing";
import type { Bank } from "../src/teller.ts";

const fits = (bank: GameBank): Bank => bank;
test("GameBank is a Bank for the teller", () => void fits);
const watches = (bank: WatchBank): Bank => bank;
test("WatchBank is a Bank for the teller", () => void watches);

test("the watch key gives every player the address the secret words give, and has no secret in it", async () => {
  for (const two of [false, true]) {
    const mnemonic = newGameMnemonic(), playersMnemonic = two ? newGameMnemonic() : undefined;
    const key = await watchKeyOf({ mnemonic, playersMnemonic, subdenom: "gold" });
    const seed = await Bip39.mnemonicToSeed(new EnglishMnemonic(playersMnemonic ?? mnemonic));
    for (const player of [1, 2, 42, 1_000_000, 2 ** 31 - 1]) {
      const wallet = await DirectSecp256k1Wallet.fromKey(Slip10.derivePath(Slip10Curve.Secp256k1, seed, makeCosmoshubPath(player)).privkey, "kptr");
      assert.equal(watchedWallet(key, player), (await wallet.getAccounts())[0].address);
    }
    for (const word of [...mnemonic.split(" "), ...(playersMnemonic ?? "").split(" ")].filter((w) => w.length > 4)) assert.ok(!key.includes(word));
  }
  assert.throws(() => watchedWallet("kptr1x.gold.zz", 1), /not a watch key/);
  assert.throws(() => watchedWallet("nonsense", 1), /not a watch key/);
});
