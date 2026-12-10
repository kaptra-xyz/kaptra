#!/usr/bin/env python3
"""Kaptra validator invitations: lets a new server join as a validator by itself.

Validators are permissioned (x/permissions): the council has to allowlist the
operator address, and the treasury sends it the test KPTR for its stake. This
service does both for whoever presents a ONE-TIME INVITE CODE, so a partner can
add a validator with one command on their own server (deploy/validator-join.sh).

  python3 kaptra-join.py serve                      HTTP service (run by systemd, user kaptra)
  python3 kaptra-join.py new [--stake KPTR] [--note text] [--days N]
                                                    prints a new invite code (once; only its hash is stored)
  python3 kaptra-join.py list                       invites and their state
  python3 kaptra-join.py revoke <code|hash prefix|open>   open = every unredeemed invite

HTTP (behind nginx on https://<domain>/api/join, 127.0.0.1 only):
  GET  /api/join  -> {"ok": true, "chain_id": ...}
  POST /api/join  {"invite": "...", "address": "kptr1...", "moniker": "..."}
       -> {"ok": true, "chain_id", "stake", "peers", "rpc_servers"}
       allowlists the address, funds it with stake + 10 KPTR for fees and marks
       the invite used by that address. The same code and address again return
       the same answer without new transactions (the join script can be re-run);
       any other address gets "invite already used".

Code distribution (the repository is private; servers get code from here):
  GET /api/join/script                       the join script (public, no secrets in it)
  GET /api/join/source   X-Invite: <code>    source archive of what the network runs now
  GET /api/join/upgrade/<name>  X-Address + X-Update-Token
                                             source for a scheduled upgrade (kaptra-autoupgrade on
                                             partner servers); the token comes with the join answer
  server-invite.sh publish [name] puts the archives into JOIN_PUB.

What a code can do: exactly one allowlisting and one transfer of the stake it
was created with, before it expires. Codes are random (144 bits) and stored as
SHA-256, so the file of invites does not reveal them.

Settings (environment, defaults in brackets):
  JOIN_LISTEN       [127.0.0.1:8092]
  JOIN_BIN          [/usr/local/bin/kaptrad]
  JOIN_HOME         [/var/lib/kaptra/node0]     keyring "test" with keys council and treasury
  JOIN_CHAIN_ID     [read from the node]
  JOIN_NODE         [tcp://127.0.0.1:26657]
  JOIN_RPC_LOCAL    [http://127.0.0.1:26657]
  JOIN_PUBLIC_IP    [this server's public IP]   for the peer address given to new nodes
  JOIN_RPC_SERVERS  [https://rpc.kaptra.xyz:443] public RPC for state sync (comma separated)
  JOIN_DB           [/var/lib/kaptra/join-invites.json]
  JOIN_GAS_PRICES   [0.0025ukptr]
"""
import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

E = os.environ.get
LISTEN = E("JOIN_LISTEN", "127.0.0.1:8092")
BIN = E("JOIN_BIN", "/usr/local/bin/kaptrad")
HOME = E("JOIN_HOME", "/var/lib/kaptra/node0")
NODE = E("JOIN_NODE", "tcp://127.0.0.1:26657")
RPC_LOCAL = E("JOIN_RPC_LOCAL", "http://127.0.0.1:26657").rstrip("/")
PUBLIC_IP = E("JOIN_PUBLIC_IP", "")
RPC_SERVERS = [s.strip() for s in E("JOIN_RPC_SERVERS", "https://rpc.kaptra.xyz:443").split(",") if s.strip()]
DB_PATH = E("JOIN_DB", "/var/lib/kaptra/join-invites.json")
PUB = E("JOIN_PUB", "/var/lib/kaptra/join-pub")   # validator-join.sh, current.tar.gz, upgrades/<name>.tar.gz
SECRET_PATH = E("JOIN_SECRET", "/var/lib/kaptra/join-secret")
GAS_PRICES = E("JOIN_GAS_PRICES", "0.0025ukptr")
DENOM = "ukptr"
FEE_BUFFER = 10_000_000  # 10 KPTR for the create-validator fee and a few more transactions
PREFIX = "kptr"
TX_LOCK = threading.Lock()

# --- bech32 address check (BIP-173), same as the faucet -----------------------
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


# --- invites (a JSON file guarded by flock, shared with the "new" command) -----
def hash_code(code):
    return hashlib.sha256(code.strip().encode()).hexdigest()


class Invites:
    """with Invites() as inv: inv.data[...] -- read-modify-write under an exclusive lock."""

    def __enter__(self):
        os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
        self.lock = open(DB_PATH + ".lock", "a")
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            with open(DB_PATH) as f:
                self.data = json.load(f)
        except FileNotFoundError:
            self.data = {}
        return self

    def save(self):
        tmp = DB_PATH + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, DB_PATH)

    def __exit__(self, *exc):
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        self.lock.close()


# --- chain --------------------------------------------------------------------
def rpc(path):
    with urllib.request.urlopen(RPC_LOCAL + path, timeout=10) as r:
        return json.load(r)["result"]


def chain_id():
    return E("JOIN_CHAIN_ID") or rpc("/status")["node_info"]["network"]


def public_ip():
    global PUBLIC_IP
    if not PUBLIC_IP:
        try:
            with urllib.request.urlopen("https://api.ipify.org", timeout=10) as r:
                PUBLIC_IP = r.read().decode().strip()
        except Exception:
            PUBLIC_IP = ""
    return PUBLIC_IP


def peers():
    """This node plus the peers it is connected to, as id@ip:port."""
    out = []
    st = rpc("/status")["node_info"]
    port = st["listen_addr"].rsplit(":", 1)[-1]
    if public_ip():
        out.append(f"{st['id']}@{public_ip()}:{port}")
    try:
        for p in rpc("/net_info")["peers"]:
            ip = p.get("remote_ip", "")
            pport = p["node_info"]["listen_addr"].rsplit(":", 1)[-1]
            if ip and not ip.startswith(("127.", "10.", "192.168.")):
                out.append(f"{p['node_info']['id']}@{ip}:{pport}")
    except Exception:
        pass
    return ",".join(dict.fromkeys(out))


def kaptrad(*args, timeout=90):
    res = subprocess.run([BIN, *args], capture_output=True, text=True, timeout=timeout)
    if res.returncode != 0:
        raise RuntimeError((res.stderr or res.stdout).strip()[-400:])
    return res.stdout


def send_tx(*args):
    """Broadcasts and waits until the transaction is in a block with code 0."""
    out = kaptrad("tx", *args, "--home", HOME, "--keyring-backend", "test", "--chain-id", chain_id(),
                  "--node", NODE, "--gas", "auto", "--gas-adjustment", "1.5", "--gas-prices", GAS_PRICES,
                  "--broadcast-mode", "sync", "-y", "-o", "json")
    res = json.loads(out[out.find("{"):])
    if res.get("code", 0) != 0:
        raise RuntimeError(f"tx rejected: {res.get('raw_log', '')[:300]}")
    txhash = res["txhash"]
    for _ in range(40):
        time.sleep(1.5)
        try:
            q = json.loads(kaptrad("query", "tx", txhash, "--node", NODE, "-o", "json", timeout=20))
        except RuntimeError:
            continue
        if q.get("code", 0) != 0:
            raise RuntimeError(f"tx failed: {q.get('raw_log', '')[:300]}")
        return txhash
    raise RuntimeError(f"tx {txhash} not in a block after 60 s")


def admit(address, note, amount):
    with TX_LOCK:  # one admission at a time keeps the council and treasury sequences right
        allowed = json.loads(kaptrad("query", "permissions", "is-allowed", address, "--node", NODE, "-o", "json"))
        if not allowed.get("allowed"):
            send_tx("permissions", "allow-validator", address, note, "--from", "council")
        # a retry after a stake transfer that landed late (the 60 s wait ran out, the
        # invite was marked failed) must not pay the stake a second time; a new
        # operator address holds nothing but what this service sent it
        bal = json.loads(kaptrad("query", "bank", "balance", address, DENOM, "--node", NODE, "-o", "json"))
        if int((bal.get("balance") or {}).get("amount") or 0) >= amount:
            return
        send_tx("bank", "send", "treasury", address, f"{amount}{DENOM}", "--from", "treasury")


def secret():
    try:
        with open(SECRET_PATH, "rb") as f:
            return f.read()
    except FileNotFoundError:
        key = secrets.token_bytes(32)
        try:
            fd = os.open(SECRET_PATH, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return secret()
        with os.fdopen(fd, "wb") as f:
            f.write(key)
        return key


def update_token(address):
    return hmac.new(secret(), b"update:" + address.encode(), hashlib.sha256).hexdigest()


def answer(inv):
    return {"ok": True, "chain_id": chain_id(), "stake": f"{inv['stake']}{DENOM}",
            "peers": peers(), "rpc_servers": RPC_SERVERS, "update_token": update_token(inv["used_by"])}


def invite_ok(code):
    """A code that may download the source: known, not revoked, and redeemed or not expired."""
    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", code.strip()):
        return False
    with Invites() as db:
        inv = db.data.get(hash_code(code))
    return bool(inv) and not inv.get("revoked") and (inv.get("state") == "done" or time.time() <= inv["expires"])


def validator_ok(address, token):
    """A validator admitted by an invite that was not revoked, with its update token."""
    if not valid_address(address) or not isinstance(token, str) or len(token) != 64:
        return False
    if not hmac.compare_digest(update_token(address), token):
        return False
    with Invites() as db:
        return any(i.get("used_by") == address and i.get("state") == "done" and not i.get("revoked")
                   for i in db.data.values())


def join(code, address, moniker):
    if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", code.strip()):
        return 400, {"ok": False, "error": "bad invite code"}
    if not valid_address(address):
        return 400, {"ok": False, "error": "bad address (kptr1...)"}
    h = hash_code(code)
    with Invites() as db:
        inv = db.data.get(h)
        if not inv or inv.get("revoked"):
            return 403, {"ok": False, "error": "unknown invite code"}
        if inv.get("used_by") and inv["used_by"] != address:
            return 403, {"ok": False, "error": "invite already used"}
        if inv.get("state") == "done":
            return 200, answer(inv)
        if inv.get("state") == "pending" and time.time() - inv.get("at", 0) < 300:
            return 409, {"ok": False, "error": "this invite is being processed, try again in a minute"}
        if time.time() > inv["expires"]:
            return 403, {"ok": False, "error": "invite expired"}
        inv.update(state="pending", used_by=address, moniker=str(moniker or "")[:64], at=int(time.time()))
        db.save()
    try:
        note = f"{inv.get('note') or 'validator'} ({inv['moniker'] or address[:12]})"[:120]
        admit(address, note, inv["stake"] + FEE_BUFFER)
        state, err = "done", None
    except Exception as e:  # the invite stays usable for the same address
        state, err = "failed", str(e)
    with Invites() as db:
        cur = db.data[h]
        cur["state"] = state
        if err:
            cur["error"] = err[:300]
        db.save()
    if err:
        print(f"join {address}: {err}", file=sys.stderr, flush=True)
        return 500, {"ok": False, "error": "could not admit the validator, try again later"}
    print(f"join {address}: admitted, stake {inv['stake']}{DENOM}", flush=True)
    return 200, answer(cur)


class Handler(BaseHTTPRequestHandler):
    server_version = "kaptra-join"

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, path, ctype):
        try:
            with open(path, "rb") as f:
                data = f.read()
        except FileNotFoundError:
            return self.reply(404, {"ok": False, "error": "not published yet"})
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/join/script":
            return self.send_file(os.path.join(PUB, "validator-join.sh"), "text/plain; charset=utf-8")
        if path == "/api/join/source":
            if not invite_ok(self.headers.get("X-Invite")):
                return self.reply(403, {"ok": False, "error": "unknown or expired invite code"})
            return self.send_file(os.path.join(PUB, "current.tar.gz"), "application/gzip")
        m = re.fullmatch(r"/api/join/upgrade/([A-Za-z0-9._-]{1,64})", path)
        if m:
            if not validator_ok(self.headers.get("X-Address"), self.headers.get("X-Update-Token")):
                return self.reply(403, {"ok": False, "error": "not an admitted validator"})
            return self.send_file(os.path.join(PUB, "upgrades", m.group(1) + ".tar.gz"), "application/gzip")
        if path != "/api/join":
            return self.reply(404, {"ok": False, "error": "not found"})
        try:
            self.reply(200, {"ok": True, "chain_id": chain_id()})
        except Exception:
            self.reply(503, {"ok": False, "error": "node not reachable"})

    def do_POST(self):
        if self.path.split("?")[0] != "/api/join":
            return self.reply(404, {"ok": False, "error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(min(n, 4096)) or b"{}")
        except Exception:
            return self.reply(400, {"ok": False, "error": "bad json"})
        self.reply(*join(body.get("invite"), body.get("address"), body.get("moniker")))

    def log_message(self, fmt, *args):
        ip = self.headers.get("X-Real-IP") if self.headers else None
        print(f"{ip or self.client_address[0]} {fmt % args}", flush=True)


def cmd_new(args):
    stake_kptr, note, days = 50_000, "partner validator", 7
    it = iter(args)
    for a in it:
        if a == "--stake":
            stake_kptr = int(next(it))
        elif a == "--note":
            note = next(it)
        elif a == "--days":
            days = float(next(it))
        else:
            sys.exit(f"unknown option {a}")
    code = secrets.token_urlsafe(18)
    with Invites() as db:
        db.data[hash_code(code)] = {"stake": stake_kptr * 1_000_000, "note": note, "created": int(time.time()),
                                    "expires": int(time.time() + days * 86400), "code_hint": code[:4]}
        db.save()
    print(code)


def cmd_list():
    with Invites() as db:
        for h, inv in sorted(db.data.items(), key=lambda kv: kv[1]["created"]):
            state = "revoked" if inv.get("revoked") else inv.get("state") or (
                "expired" if time.time() > inv["expires"] else "open")
            print(f"{inv.get('code_hint', '????')}…  {h[:10]}  {state:8} stake {inv['stake'] // 1_000_000} KPTR"
                  f"  {time.strftime('%Y-%m-%d', time.gmtime(inv['created']))}  {inv.get('note', '')}"
                  f"  {inv.get('used_by') or ''} {inv.get('moniker') or ''} {inv.get('error') or ''}")


def cmd_revoke(prefix):
    with Invites() as db:
        if prefix == "open":  # every invite nobody has redeemed yet
            hits = [h for h, inv in db.data.items() if not inv.get("used_by") and not inv.get("revoked")]
            for h in hits:
                db.data[h]["revoked"] = True
            db.save()
            return print(f"revoked {len(hits)}")
        hits = [h for h, inv in db.data.items()
                if h.startswith(prefix) or (len(prefix) >= 4 and hash_code(prefix) == h)]
        if not hits:
            sys.exit("no such invite")
        for h in hits:
            db.data[h]["revoked"] = True
        db.save()
    print(f"revoked {len(hits)}")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if cmd == "serve":
        host, port = LISTEN.rsplit(":", 1)
        print(f"kaptra-join on {LISTEN}, keys in {HOME}", flush=True)
        ThreadingHTTPServer((host, int(port)), Handler).serve_forever()
    elif cmd == "new":
        cmd_new(sys.argv[2:])
    elif cmd == "list":
        cmd_list()
    elif cmd == "revoke" and len(sys.argv) == 3:
        cmd_revoke(sys.argv[2])
    else:
        sys.exit(__doc__)
