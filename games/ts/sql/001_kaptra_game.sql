-- kaptra-game: what the teller keeps in PostgreSQL (PgStore). The same statements PgStore.migrate() runs; each can be run again.

CREATE TABLE IF NOT EXISTS kaptra_meta (key text PRIMARY KEY, value text NOT NULL);

CREATE TABLE IF NOT EXISTS kaptra_ops (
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
);

CREATE INDEX IF NOT EXISTS kaptra_ops_open ON kaptra_ops (id) WHERE NOT (state IN ('done','undone') AND settled);

CREATE INDEX IF NOT EXISTS kaptra_ops_player ON kaptra_ops (player, created_at);

CREATE INDEX IF NOT EXISTS kaptra_ops_recent ON kaptra_ops (created_at);

CREATE UNIQUE INDEX IF NOT EXISTS kaptra_ops_one ON kaptra_ops (player) WHERE state IN ('new','held','signed') AND kind <> 'reissue';

CREATE OR REPLACE FUNCTION kaptra_create(p_kind text, p_player bigint, p_amount numeric, p_chain text, p_guard boolean, p_per_minute integer, p_player_day numeric, p_game_day numeric)
RETURNS TABLE (refused text, op_id bigint) LANGUAGE plpgsql AS $fn$
DECLARE new_id bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('kaptra_ops'));
  IF p_guard THEN
    IF EXISTS (SELECT 1 FROM kaptra_ops o WHERE o.player = p_player AND NOT (o.state IN ('done','undone') AND o.settled)) THEN
      RETURN QUERY SELECT 'busy'::text, NULL::bigint; RETURN;
    END IF;
    IF p_per_minute IS NOT NULL AND (SELECT count(*) FROM kaptra_ops o WHERE o.player = p_player AND o.kind <> 'reissue' AND o.created_at >= now() - interval '60 seconds') >= p_per_minute THEN
      RETURN QUERY SELECT 'rate'::text, NULL::bigint; RETURN;
    END IF;
    IF p_kind = 'out' AND p_player_day IS NOT NULL AND (SELECT COALESCE(sum(o.amount), 0) FROM kaptra_ops o WHERE o.player = p_player AND o.kind = 'out' AND o.state <> 'undone' AND o.created_at >= now() - interval '24 hours') + p_amount > p_player_day THEN
      RETURN QUERY SELECT 'player-day'::text, NULL::bigint; RETURN;
    END IF;
    IF p_kind = 'out' AND p_game_day IS NOT NULL AND (SELECT COALESCE(sum(o.amount), 0) FROM kaptra_ops o WHERE o.kind = 'out' AND o.state <> 'undone' AND o.created_at >= now() - interval '24 hours') + p_amount > p_game_day THEN
      RETURN QUERY SELECT 'game-day'::text, NULL::bigint; RETURN;
    END IF;
  END IF;
  INSERT INTO kaptra_ops (kind, player, amount, chain) VALUES (p_kind, p_player, p_amount, p_chain) RETURNING id INTO new_id;
  RETURN QUERY SELECT NULL::text, new_id;
END
$fn$;
