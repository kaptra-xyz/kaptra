// kaptra-game/sqlite: the teller's operations in one file on disk, with the SQLite that is built into Node. No database to
// install: this is what the teller service (serve.ts) uses when it is given no PostgreSQL.
//
//   const store = await SqliteStore.open("./kaptra-teller.sqlite");
//
// One process at a time: the file is locked while it is open, and the clock is this process's own. A game with several
// server processes that all talk to the store themselves takes PgStore; a game that talks to one teller service takes this.
// Every write is synchronous and is on disk (journal WAL, synchronous FULL) before the method returns.
import type { Guard, Op, OpKind, OpState, Store } from "./teller.ts";

type Db = import("node:sqlite").DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kaptra_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kaptra_ops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('out','in','reissue')),
  player      INTEGER NOT NULL,
  amount      TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new','held','signed','done','undone')),
  hash        TEXT,
  last_height INTEGER,
  earlier     TEXT NOT NULL DEFAULT '[]',
  settled     INTEGER NOT NULL DEFAULT 0,
  chain       TEXT NOT NULL,
  created_ms  INTEGER NOT NULL,
  ended_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS kaptra_ops_open ON kaptra_ops (id) WHERE NOT (state IN ('done','undone') AND settled = 1);
CREATE INDEX IF NOT EXISTS kaptra_ops_player ON kaptra_ops (player, created_ms);
CREATE INDEX IF NOT EXISTS kaptra_ops_recent ON kaptra_ops (created_ms);
CREATE UNIQUE INDEX IF NOT EXISTS kaptra_ops_one ON kaptra_ops (player) WHERE state IN ('new','held','signed') AND kind <> 'reissue';
`;
const OPEN = "NOT (state IN ('done','undone') AND settled = 1)";

export class SqliteStore implements Store {
  private readonly db: Db;
  /** The clock, in ms; a test can move it. */
  now: () => number = () => Date.now();

  private constructor(db: Db) { this.db = db; }

  /** Opens (and creates, if it is not there) the file. ":memory:" keeps nothing: for tests. */
  static async open(path: string): Promise<SqliteStore> {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);
    return new SqliteStore(db);
  }
  close(): void { this.db.close(); }

  private op(r: any): Op {
    return { id: String(r.id), kind: r.kind as OpKind, player: Number(r.player), amount: BigInt(r.amount), state: r.state as OpState, hash: r.hash ?? null, lastHeight: r.last_height == null ? null : Number(r.last_height), earlier: JSON.parse(r.earlier), settled: !!r.settled, chain: r.chain, ageSec: (this.now() - Number(r.created_ms)) / 1000 };
  }
  private changed(sql: string, ...params: (string | number | null)[]): boolean { return Number(this.db.prepare(sql).run(...params).changes) > 0; }
  private all(sql: string, ...params: (string | number | null)[]): any[] { return this.db.prepare(sql).all(...params); }
  /** Everything inside happens together or not at all, and nothing else is written meanwhile. */
  private together<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  async identity() { const r = this.all("SELECT value FROM kaptra_meta WHERE key = 'network'")[0]; return r ? String(r.value) : null; }
  async bind(identity: string, from: string | null) {
    return from === null
      ? this.changed("INSERT INTO kaptra_meta (key, value) VALUES ('network', ?) ON CONFLICT (key) DO NOTHING", identity)
      : this.changed("UPDATE kaptra_meta SET value = ? WHERE key = 'network' AND value = ?", identity, from);
  }
  async create(o: { kind: OpKind; player: number; amount: bigint; chain: string }, guard?: Guard) {
    const now = this.now();
    // Amounts are kept as text (they can be larger than SQLite's integers), so the sums of the day are added here.
    const went = (rows: any[]) => rows.reduce((sum: bigint, r) => sum + BigInt(r.amount), 0n);
    const id = this.together(() => {
      if (guard) {
        if (this.all(`SELECT 1 FROM kaptra_ops WHERE player = ? AND ${OPEN} LIMIT 1`, o.player).length) return "busy" as const;
        if (guard.perMinute !== undefined && Number(this.all("SELECT count(*) AS n FROM kaptra_ops WHERE player = ? AND kind <> 'reissue' AND created_ms >= ?", o.player, now - 60_000)[0].n) >= guard.perMinute) return "rate" as const;
        if (o.kind === "out" && guard.perPlayerDay !== undefined && went(this.all("SELECT amount FROM kaptra_ops WHERE player = ? AND kind = 'out' AND state <> 'undone' AND created_ms >= ?", o.player, now - 86_400_000)) + o.amount > guard.perPlayerDay) return "player-day" as const;
        if (o.kind === "out" && guard.perDay !== undefined && went(this.all("SELECT amount FROM kaptra_ops WHERE kind = 'out' AND state <> 'undone' AND created_ms >= ?", now - 86_400_000)) + o.amount > guard.perDay) return "game-day" as const;
      }
      return String(this.db.prepare("INSERT INTO kaptra_ops (kind, player, amount, chain, created_ms) VALUES (?, ?, ?, ?, ?)").run(o.kind, o.player, o.amount.toString(), o.chain, now).lastInsertRowid);
    });
    if (id === "busy" || id === "rate" || id === "player-day" || id === "game-day") return id;
    return (await this.get(id))!;
  }
  async get(id: string) { const r = /^\d+$/.test(id) ? this.all("SELECT * FROM kaptra_ops WHERE id = ?", id)[0] : undefined; return r ? this.op(r) : null; }
  async hold(id: string) { return this.changed("UPDATE kaptra_ops SET state = 'held' WHERE id = ? AND state = 'new'", id); }
  async signed(id: string, hash: string, lastHeight: number, replaces: string | null) {
    return replaces === null
      ? this.changed("UPDATE kaptra_ops SET state = 'signed', hash = ?, last_height = ? WHERE id = ? AND state = 'held'", hash, lastHeight, id)
      : this.changed("UPDATE kaptra_ops SET earlier = json_insert(earlier, '$[#]', hash), hash = ?, last_height = ? WHERE id = ? AND state = 'signed' AND hash = ?", hash, lastHeight, id, replaces);
  }
  async end(id: string, state: "done" | "undone", owed: boolean, seen: { state: OpState; hash: string | null }) {
    return this.changed("UPDATE kaptra_ops SET state = ?, settled = ?, ended_ms = ? WHERE id = ? AND state IN ('new','held','signed') AND state = ? AND hash IS ?", state, owed ? 0 : 1, this.now(), id, seen.state, seen.hash);
  }
  async settle(id: string) { return this.changed("UPDATE kaptra_ops SET settled = 1 WHERE id = ? AND state IN ('done','undone') AND settled = 0", id); }
  async open(player?: number) {
    return (player === undefined ? this.all(`SELECT * FROM kaptra_ops WHERE ${OPEN} ORDER BY id`) : this.all(`SELECT * FROM kaptra_ops WHERE ${OPEN} AND player = ? ORDER BY id`, player)).map((r) => this.op(r));
  }
  async beat() { this.db.prepare("INSERT INTO kaptra_meta (key, value) VALUES ('teller', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(this.now())); }
  async beatAgeSec() { const r = this.all("SELECT value FROM kaptra_meta WHERE key = 'teller'")[0]; return r ? (this.now() - Number(r.value)) / 1000 : null; }
  async totals(chain: string) {
    const by = new Map<string, { player: number; kind: OpKind; state: OpState; amount: bigint }>();
    for (const r of this.all("SELECT player, kind, state, amount FROM kaptra_ops WHERE chain = ?", chain)) {
      const key = `${r.player}/${r.kind}/${r.state}`, row = by.get(key) ?? { player: Number(r.player), kind: r.kind as OpKind, state: r.state as OpState, amount: 0n };
      row.amount += BigInt(r.amount); by.set(key, row);
    }
    return [...by.values()];
  }
}
