#!/usr/bin/env python3
"""Kaptra testnet faucet: a tiny HTTP service with no dependencies.

POST /api/faucet  {"address": "kptr1..."}  ->  {"ok": true, "txhash": "...", "amount": "110000000ukptr"}
GET  /api/faucet  ->  {"ok": true, "amount": "...", "cooldown_hours": 24}

It sends tokens with the kaptrad CLI from a key in a local keyring, one
transaction at a time, and remembers addresses and IPs in SQLite so each gets
tokens once per cooldown period. Run it behind nginx on 127.0.0.1 only.

Settings (environment variables, defaults in brackets):
  FAUCET_LISTEN      [127.0.0.1:8088]
  FAUCET_BIN         [kaptrad]
  FAUCET_HOME        [/var/lib/kaptra/node0]
  FAUCET_KEY         [faucet]
  FAUCET_KEYRING     [test]
  FAUCET_CHAIN_ID    [kaptra-testnet-1]
  FAUCET_NODE        [tcp://127.0.0.1:26657]
  FAUCET_DENOM       [ukptr]
  FAUCET_AMOUNT      [110000000]           (110 KPTR: the 100 KPTR token fee plus gas)
  FAUCET_EXTRA       []                    more coins per request, e.g. 100000000uusdc
  FAUCET_GAS_PRICES  [0.0025ukptr]
  FAUCET_PREFIX      [kptr]
  FAUCET_COOLDOWN_H  [24]
  FAUCET_DB          [/var/lib/kaptra/faucet.sqlite]
"""
import json
import os
import sqlite3
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

E = os.environ.get
LISTEN = E("FAUCET_LISTEN", "127.0.0.1:8088")
BIN = E("FAUCET_BIN", "kaptrad")
HOME = E("FAUCET_HOME", "/var/lib/kaptra/node0")
KEY = E("FAUCET_KEY", "faucet")
KEYRING = E("FAUCET_KEYRING", "test")
CHAIN_ID = E("FAUCET_CHAIN_ID", "kaptra-testnet-1")
NODE = E("FAUCET_NODE", "tcp://127.0.0.1:26657")
DENOM = E("FAUCET_DENOM", "ukptr")
AMOUNT = int(E("FAUCET_AMOUNT", "110000000"))
EXTRA = E("FAUCET_EXTRA", "").strip().strip(",")
COINS = f"{AMOUNT}{DENOM}" + (f",{EXTRA}" if EXTRA else "")
GAS_PRICES = E("FAUCET_GAS_PRICES", "0.0025ukptr")
PREFIX = E("FAUCET_PREFIX", "kptr")
COOLDOWN = int(float(E("FAUCET_COOLDOWN_H", "24")) * 3600)
DB_PATH = E("FAUCET_DB", "/var/lib/kaptra/faucet.sqlite")

SEND_LOCK = threading.Lock()   # one transaction at a time keeps the account sequence right
DB_LOCK = threading.Lock()

# --- bech32 address check (BIP-173) ---------------------------------------
CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"


def _polymod(values):
    gen = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]
    chk = 1
    for v in values:
        top = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ v
        for i in range(5):
            chk ^= gen[i] if ((top >> i) & 1) else 0
    return chk


def valid_address(addr):
    if not isinstance(addr, str) or len(addr) > 90 or addr.lower() != addr:
        return False
    pos = addr.rfind("1")
    hrp, data = addr[:pos], addr[pos + 1:]
    if hrp != PREFIX or len(data) < 38 or any(c not in CHARSET for c in data):
        return False
    values = [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp] + [CHARSET.find(c) for c in data]
    return _polymod(values) == 1


# --- storage ----------------------------------------------------------------
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.execute("CREATE TABLE IF NOT EXISTS grants (who TEXT PRIMARY KEY, at INTEGER NOT NULL)")
    return conn


def reserve(keys):
    """Checks the cooldown and, if it is over, books the keys - in one step,
    so that parallel requests for the same address or IP can not both pass.
    Returns the seconds left to wait (0 means booked)."""
    now = int(time.time())
    with DB_LOCK, db() as conn:
        rows = conn.execute(f"SELECT at FROM grants WHERE who IN ({','.join('?' * len(keys))})", keys).fetchall()
        last = max((r[0] for r in rows), default=0)
        left = max(0, last + COOLDOWN - now)
        if not left:
            conn.executemany("INSERT OR REPLACE INTO grants (who, at) VALUES (?, ?)", [(k, now) for k in keys])
    return left


# --- sending ----------------------------------------------------------------
def send(address):
    cmd = [BIN, "tx", "bank", "send", KEY, address, COINS,
           "--home", HOME, "--keyring-backend", KEYRING, "--chain-id", CHAIN_ID, "--node", NODE,
           "--gas", "auto", "--gas-adjustment", "1.5", "--gas-prices", GAS_PRICES,
           "--broadcast-mode", "sync", "-y", "-o", "json"]
    with SEND_LOCK:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        time.sleep(0.5)  # let the mempool see the new sequence before the next send
    out = res.stdout.strip()
    try:
        data = json.loads(out[out.index("{"):]) if "{" in out else {}
    except ValueError:
        data = {}
    if res.returncode != 0 or data.get("code", 1) != 0:
        err = (data.get("raw_log") or res.stderr or out or "send failed").strip().splitlines()[-1][:200]
        raise RuntimeError(err)
    return data["txhash"]


class Handler(BaseHTTPRequestHandler):
    server_version = "kaptra-faucet"

    def _json(self, code, body):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, fmt, *args):
        print("%s %s" % (self.client_ip(), fmt % args), flush=True)

    def client_ip(self):
        return (self.headers.get("X-Real-IP") or self.client_address[0]).strip()

    def do_GET(self):
        if self.path.rstrip("/") != "/api/faucet":
            return self._json(404, {"ok": False, "error": "not found"})
        self._json(200, {"ok": True, "amount": COINS, "cooldown_hours": COOLDOWN // 3600, "chain_id": CHAIN_ID})

    def do_POST(self):
        if self.path.rstrip("/") != "/api/faucet":
            return self._json(404, {"ok": False, "error": "not found"})
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 4096)
            body = json.loads(self.rfile.read(length) or b"{}")
            address = str(body.get("address", "")).strip()
        except (ValueError, AttributeError):
            return self._json(400, {"ok": False, "error": "send JSON like {\"address\": \"%s1...\"}" % PREFIX})
        if not valid_address(address):
            return self._json(400, {"ok": False, "error": f"invalid {PREFIX}1... address"})
        keys = ["addr:" + address, "ip:" + self.client_ip()]
        left = reserve(keys)  # check and book at once: parallel requests can not double-spend
        if left:
            return self._json(429, {"ok": False, "error": "already funded recently", "retry_after_seconds": left})
        try:
            txhash = send(address)
        except Exception as e:  # noqa: BLE001 - report any CLI failure to the caller
            with DB_LOCK, db() as conn:
                conn.executemany("DELETE FROM grants WHERE who = ?", [(k,) for k in keys])
            return self._json(503, {"ok": False, "error": str(e)})
        self._json(200, {"ok": True, "txhash": txhash, "amount": COINS})


def main():
    host, port = LISTEN.rsplit(":", 1)
    db().close()
    print(f"faucet on {LISTEN}: {COINS} from key '{KEY}' every {COOLDOWN // 3600} h", flush=True)
    ThreadingHTTPServer((host, int(port)), Handler).serve_forever()


if __name__ == "__main__":
    main()
