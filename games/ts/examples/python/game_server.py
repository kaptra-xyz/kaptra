#!/usr/bin/env python3
"""A game's server that is not Node, talking to the Kaptra teller service. Standard library only.

It is the whole of what a game has to write: the two handlers the service calls (debit, credit), safe to call twice with
the same operation id, and the three requests the game makes to the service (out, in, wallet).

    KAPTRA_TOKEN=... KAPTRA_TELLER=http://127.0.0.1:8787 python3 game_server.py

The game's own addresses (what its client would call after the game has checked who the player is):
    POST /play?player=42          the player earns 100 coins in the game
    GET  /me?player=42            balance in the game and in the wallet
    POST /to-wallet?player=42&amount=300
    POST /to-game?player=42&amount=100
The service calls:
    POST /kaptra/debit  {"op", "player", "amount"}          -> {"ok": true} taken (now or before) / {"ok": false} not enough
    POST /kaptra/credit {"op", "player", "amount", "why"}   -> {"ok": true}
    POST /kaptra/end    {"id", "kind", "state", ...}         -> told once that an operation is over
"""
import hmac
import json
import os
import sqlite3
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ["KAPTRA_TOKEN"]
TELLER = os.environ.get("KAPTRA_TELLER", "http://127.0.0.1:8787")
PORT = int(os.environ.get("GAME_PORT", "9000"))

db = sqlite3.connect(os.environ.get("GAME_DB", "game.sqlite"), check_same_thread=False, isolation_level=None)
lock = threading.Lock()
db.executescript("""
CREATE TABLE IF NOT EXISTS players (id INTEGER PRIMARY KEY, coins INTEGER NOT NULL DEFAULT 0 CHECK (coins >= 0));
-- One row for every change the teller asked for. The primary key is what makes a repeated request change nothing.
CREATE TABLE IF NOT EXISTS kaptra_moves (ref TEXT PRIMARY KEY, player INTEGER NOT NULL, amount INTEGER NOT NULL, ok INTEGER NOT NULL);
""")


def debit(op, player, amount):
    """Takes `amount` from the player once for this operation. Asked again, it answers what it answered then."""
    with lock:
        db.execute("BEGIN IMMEDIATE")
        try:
            before = db.execute("SELECT ok FROM kaptra_moves WHERE ref = ?", (f"debit:{op}",)).fetchone()
            if before is not None:
                db.execute("COMMIT")
                return bool(before[0])
            taken = db.execute("UPDATE players SET coins = coins - ? WHERE id = ? AND coins >= ?", (amount, player, amount)).rowcount == 1
            db.execute("INSERT INTO kaptra_moves (ref, player, amount, ok) VALUES (?, ?, ?, ?)", (f"debit:{op}", player, -amount, int(taken)))
            db.execute("COMMIT")
            return taken
        except BaseException:
            db.execute("ROLLBACK")
            raise


def credit(op, player, amount):
    """Gives `amount` to the player once for this operation."""
    with lock:
        db.execute("BEGIN IMMEDIATE")
        try:
            if db.execute("INSERT OR IGNORE INTO kaptra_moves (ref, player, amount, ok) VALUES (?, ?, ?, 1)", (f"credit:{op}", player, amount)).rowcount == 1:
                db.execute("INSERT INTO players (id, coins) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET coins = coins + excluded.coins", (player, amount))
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise


def teller(method, path, body=None):
    """A request to the teller service. Never made while this server holds a lock: the service calls back (debit) before it answers."""
    request = urllib.request.Request(TELLER + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=30) as answer:
            return answer.status, json.loads(answer.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, value):
        text = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(text)))
        self.end_headers()
        self.wfile.write(text)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(url.query)
        if url.path == "/me":
            player = int(query["player"][0])
            row = db.execute("SELECT coins FROM players WHERE id = ?", (player,)).fetchone()
            status, wallet = teller("GET", f"/v1/wallet?player={player}")
            return self.reply(200, {"game": row[0] if row else 0, "wallet": wallet if status == 200 else None})
        self.reply(404, {})

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(url.query)
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if url.path.startswith("/kaptra/"):
            # Only the teller service may call these: whoever can call credit can print the game's money.
            if not hmac.compare_digest(self.headers.get("Authorization") or "", f"Bearer {TOKEN}"):
                return self.reply(401, {})
            if url.path == "/kaptra/debit":
                return self.reply(200, {"ok": debit(body["op"], int(body["player"]), int(body["amount"]))})
            if url.path == "/kaptra/credit":
                credit(body["op"], int(body["player"]), int(body["amount"]))
                return self.reply(200, {"ok": True})
            if url.path == "/kaptra/end":
                print(f"operation {body['id']}: {body['kind']} of {body['amount']} for player {body['player']} is {body['state']}", flush=True)
                return self.reply(200, {})
            return self.reply(404, {})
        player = int(query["player"][0])
        if url.path == "/play":
            with lock:
                db.execute("INSERT INTO players (id, coins) VALUES (?, 100) ON CONFLICT (id) DO UPDATE SET coins = coins + 100", (player,))
            return self.reply(200, {"ok": True})
        if url.path in ("/to-wallet", "/to-game"):
            status, answer = teller("POST", "/v1/out" if url.path == "/to-wallet" else "/v1/in", {"player": player, "amount": query["amount"][0]})
            return self.reply(status, answer)
        self.reply(404, {})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"game server on http://127.0.0.1:{PORT}, teller at {TELLER}", file=sys.stderr, flush=True)
    server.serve_forever()
