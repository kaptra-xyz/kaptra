// kaptra-game/pg: the teller's operations in PostgreSQL.
//
//   import pg from "pg";
//   const pool = new pg.Pool();
//   const store = new PgStore((sql, params) => pool.query(sql, params));
//   await store.migrate();          // creates the two tables if they are not there (the same SQL is in sql/001_kaptra_game.sql)
//
// It takes a function instead of a driver, so it works with pg, with PGlite and with a game's own queue of queries, and this
// package does not depend on any of them. Every method is one statement: what must happen once is guarded by its WHERE.
import type { Guard, Op, OpKind, OpState, Store } from "./teller.ts";

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

/** The statements that create what PgStore needs; each can be run again. */
export const statements = (prefix = "kaptra"): string[] => [
`CREATE TABLE IF NOT EXISTS ${prefix}_meta (key text PRIMARY KEY, value text NOT NULL)`,
`CREATE TABLE IF NOT EXISTS ${prefix}_ops (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('out','in','reissue')),
  player      bigint NOT NULL,
  amount      numeric(40,0) NOT NULL CHECK (amount > 0),
  state       text NOT NULL DEFAULT 'new' CHECK (state IN ('new','held','signed','done','undone')),
  hash        text,
  last_height bigint,
  earlier     text[] NOT NULL DEFAULT '{}',
  settled     boolean NOT NULL DEFAULT false,
  chain       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz
)`,
`CREATE INDEX IF NOT EXISTS ${prefix}_ops_open ON ${prefix}_ops (id) WHERE NOT (state IN ('done','undone') AND settled)`,
`CREATE INDEX IF NOT EXISTS ${prefix}_ops_player ON ${prefix}_ops (player, created_at)`,
`CREATE INDEX IF NOT EXISTS ${prefix}_ops_recent ON ${prefix}_ops (created_at)`,
// One operation of a player at a time, by the database itself, whatever the code above it does.
`CREATE UNIQUE INDEX IF NOT EXISTS ${prefix}_ops_one ON ${prefix}_ops (player) WHERE state IN ('new','held','signed') AND kind <> 'reissue'`,
// Creation with its checks in one indivisible step: the lock makes requests of the same instant wait for each other, and
// each statement inside sees what the one before it wrote.
`CREATE OR REPLACE FUNCTION ${prefix}_create(p_kind text, p_player bigint, p_amount numeric, p_chain text, p_guard boolean, p_per_minute integer, p_player_day numeric, p_game_day numeric)
RETURNS TABLE (refused text, op_id bigint) LANGUAGE plpgsql AS $fn$
DECLARE new_id bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('${prefix}_ops'));
  IF p_guard THEN
    IF EXISTS (SELECT 1 FROM ${prefix}_ops o WHERE o.player = p_player AND NOT (o.state IN ('done','undone') AND o.settled)) THEN
      RETURN QUERY SELECT 'busy'::text, NULL::bigint; RETURN;
    END IF;
    IF p_per_minute IS NOT NULL AND (SELECT count(*) FROM ${prefix}_ops o WHERE o.player = p_player AND o.kind <> 'reissue' AND o.created_at >= now() - interval '60 seconds') >= p_per_minute THEN
      RETURN QUERY SELECT 'rate'::text, NULL::bigint; RETURN;
    END IF;
    IF p_kind = 'out' AND p_player_day IS NOT NULL AND (SELECT COALESCE(sum(o.amount), 0) FROM ${prefix}_ops o WHERE o.player = p_player AND o.kind = 'out' AND o.state <> 'undone' AND o.created_at >= now() - interval '24 hours') + p_amount > p_player_day THEN
      RETURN QUERY SELECT 'player-day'::text, NULL::bigint; RETURN;
    END IF;
    IF p_kind = 'out' AND p_game_day IS NOT NULL AND (SELECT COALESCE(sum(o.amount), 0) FROM ${prefix}_ops o WHERE o.kind = 'out' AND o.state <> 'undone' AND o.created_at >= now() - interval '24 hours') + p_amount > p_game_day THEN
      RETURN QUERY SELECT 'game-day'::text, NULL::bigint; RETURN;
    END IF;
  END IF;
  INSERT INTO ${prefix}_ops (kind, player, amount, chain) VALUES (p_kind, p_player, p_amount, p_chain) RETURNING id INTO new_id;
  RETURN QUERY SELECT NULL::text, new_id;
END
$fn$`,
];
export const schema = (prefix = "kaptra"): string => statements(prefix).map((s) => `${s};\n`).join("\n");

/**
 * For a game whose balances are in the same database: run this inside the transaction of your debit, with the operation's
 * id as $1, after the amount is taken. The balance and the operation then change together or not at all, and a debit asked
 * again finds the operation held and is not asked at all.
 */
export const holdSql = (prefix = "kaptra"): string => `UPDATE ${prefix}_ops SET state = 'held' WHERE id = $1 AND state = 'new'`;

export class PgStore implements Store {
  private readonly q: Query;
  private readonly ops: string;
  private readonly meta: string;
  private readonly prefix: string;
  private readonly cols: string;

  /** `prefix` names the tables (<prefix>_ops, <prefix>_meta); two games in one database take two prefixes. */
  constructor(query: Query, o: { prefix?: string } = {}) {
    const prefix = o.prefix ?? "kaptra";
    if (!/^[a-z_][a-z0-9_]{0,30}$/.test(prefix)) throw new Error("prefix: lowercase letters, digits and _ are expected");
    this.q = query; this.prefix = prefix; this.ops = `${prefix}_ops`; this.meta = `${prefix}_meta`;
    this.cols = "id::text AS id, kind, player::text AS player, amount::text AS amount, state, hash, last_height::text AS last_height, earlier, settled, chain, EXTRACT(EPOCH FROM (now() - created_at))::float8 AS age_sec";
  }

  async migrate(): Promise<void> { for (const statement of statements(this.prefix)) await this.q(statement); }

  private op(r: any): Op {
    return { id: String(r.id), kind: r.kind as OpKind, player: Number(r.player), amount: BigInt(r.amount), state: r.state as OpState, hash: r.hash ?? null, lastHeight: r.last_height == null ? null : Number(r.last_height), earlier: Array.isArray(r.earlier) ? r.earlier.map(String) : [], settled: !!r.settled, chain: r.chain, ageSec: Number(r.age_sec) };
  }
  private async changed(sql: string, params: unknown[]): Promise<boolean> { return (await this.q(`${sql} RETURNING 1 AS ok`, params)).rows.length > 0; }

  async identity() { const r = (await this.q(`SELECT value FROM ${this.meta} WHERE key = 'network'`)).rows[0]; return r ? String(r.value) : null; }
  async bind(identity: string, from: string | null) {
    return from === null
      ? this.changed(`INSERT INTO ${this.meta} (key, value) VALUES ('network', $1) ON CONFLICT (key) DO NOTHING`, [identity])
      : this.changed(`UPDATE ${this.meta} SET value = $1 WHERE key = 'network' AND value = $2`, [identity, from]);
  }
  async create(o: { kind: OpKind; player: number; amount: bigint; chain: string }, guard?: Guard) {
    const r = (await this.q(`SELECT refused, op_id::text AS op_id FROM ${this.prefix}_create($1, $2, $3, $4, $5, $6, $7, $8)`,
      [o.kind, o.player, o.amount.toString(), o.chain, !!guard, guard?.perMinute ?? null, guard?.perPlayerDay?.toString() ?? null, guard?.perDay?.toString() ?? null])).rows[0];
    if (r.refused) return r.refused as "busy" | "rate" | "player-day" | "game-day";
    return (await this.get(String(r.op_id)))!;
  }
  async get(id: string) { const r = (await this.q(`SELECT ${this.cols} FROM ${this.ops} WHERE id = $1`, [id])).rows[0]; return r ? this.op(r) : null; }
  async hold(id: string) { return this.changed(`UPDATE ${this.ops} SET state = 'held' WHERE id = $1 AND state = 'new'`, [id]); }
  async signed(id: string, hash: string, lastHeight: number, replaces: string | null) {
    return replaces === null
      ? this.changed(`UPDATE ${this.ops} SET state = 'signed', hash = $2, last_height = $3 WHERE id = $1 AND state = 'held'`, [id, hash, lastHeight])
      : this.changed(`UPDATE ${this.ops} SET hash = $2, last_height = $3, earlier = earlier || hash WHERE id = $1 AND state = 'signed' AND hash = $4`, [id, hash, lastHeight, replaces]);
  }
  async end(id: string, state: "done" | "undone", owed: boolean, seen: { state: OpState; hash: string | null }) {
    return this.changed(`UPDATE ${this.ops} SET state = $2, settled = $3, ended_at = now() WHERE id = $1 AND state IN ('new','held','signed') AND state = $4 AND hash IS NOT DISTINCT FROM $5::text`, [id, state, !owed, seen.state, seen.hash]);
  }
  async settle(id: string) { return this.changed(`UPDATE ${this.ops} SET settled = true WHERE id = $1 AND state IN ('done','undone') AND NOT settled`, [id]); }
  async open(player?: number) {
    const mine = player === undefined ? "" : " AND player = $1";
    return (await this.q(`SELECT ${this.cols} FROM ${this.ops} WHERE NOT (state IN ('done','undone') AND settled)${mine} ORDER BY id`, player === undefined ? [] : [player])).rows.map((r) => this.op(r));
  }
  async beat() { await this.q(`INSERT INTO ${this.meta} (key, value) VALUES ('teller', extract(epoch from clock_timestamp())::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`); }
  async beatAgeSec() {
    const r = (await this.q(`SELECT (extract(epoch from clock_timestamp()) - value::float8)::float8 AS age FROM ${this.meta} WHERE key = 'teller'`)).rows[0];
    return r ? Number(r.age) : null;
  }
  async totals(chain: string) {
    return (await this.q(`SELECT player::text AS player, kind, state, sum(amount)::text AS amount FROM ${this.ops} WHERE chain = $1 GROUP BY player, kind, state`, [chain])).rows
      .map((r) => ({ player: Number(r.player), kind: r.kind as OpKind, state: r.state as OpState, amount: BigInt(r.amount) }));
  }
}
