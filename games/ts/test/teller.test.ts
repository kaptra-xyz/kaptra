import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { conformance, memoryGame } from "../src/conformance.ts";
import { PgStore } from "../src/pg.ts";
import { MemoryStore } from "../src/teller.ts";

test("the teller keeps money whole with the store in memory", async () => {
  await conformance(() => { const game = memoryGame(); return { store: new MemoryStore(), game, balance: game.balance, fund: game.fund }; }, { log: () => {} });
});

test("the teller keeps money whole with the store in PostgreSQL", async () => {
  const db = new PGlite();
  const store = new PgStore((sql, params) => db.query(sql, params as any[]));
  await store.migrate();
  await conformance(async () => {
    await db.exec("TRUNCATE kaptra_ops RESTART IDENTITY; TRUNCATE kaptra_meta;");
    const game = memoryGame();
    return { store, game, balance: game.balance, fund: game.fund };
  }, { log: () => {} });
  await db.close();
});
