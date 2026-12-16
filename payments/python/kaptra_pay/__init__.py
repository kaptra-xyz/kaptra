"""Accept payments from AI agents on Kaptra over HTTP 402 (x402 v2).

    from fastapi import FastAPI
    from kaptra_pay import KaptraPaywall, Price

    app = FastAPI()
    app.add_middleware(
        KaptraPaywall,
        pay_to="kptr1...",                       # your address
        facilitator="http://127.0.0.1:4020",
        routes={"/answer": Price.kptr("0.05")},  # path -> price; other paths are free
        webhook=("https://you.example/hook", "whsec_..."),
    )

An unpaid request gets 402 with the price. An agent pays and repeats the
request with a PAYMENT-SIGNATURE header; the payment is settled on chain
through the facilitator before your handler runs, and the response carries
PAYMENT-RESPONSE. The handler finds the receipt in request.scope["kaptra_payment"].
No third-party dependencies.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.request
from dataclasses import dataclass
from typing import Awaitable, Callable, Dict, Optional, Tuple, Union

__all__ = ["Price", "KaptraPaywall", "Facilitator", "sign_webhook", "verify_webhook"]

X402_VERSION = 2
SCHEME = "exact"
H_REQUIRED, H_SIGNATURE, H_RESPONSE = "PAYMENT-REQUIRED", "PAYMENT-SIGNATURE", "PAYMENT-RESPONSE"
_INVOICE_RE = re.compile(r"^[\x21-\x7e]{1,128}$")


@dataclass(frozen=True)
class Price:
    amount: str  # smallest unit of asset
    asset: str   # bank denom: "ukptr" or an ibc/... USDC denom

    @staticmethod
    def kptr(value: Union[str, int, float]) -> "Price":
        s = str(value).strip()
        if not re.fullmatch(r"\d+(\.\d{1,6})?", s):
            raise ValueError(f"bad KPTR price {s!r}")
        i, _, f = s.partition(".")
        return Price(str(int(i) * 1_000_000 + int(f.ljust(6, "0") or 0)), "ukptr")


def _b64(o) -> str:
    return base64.b64encode(json.dumps(o, separators=(",", ":")).encode()).decode()


def _unb64(s: Optional[str]):
    if not s:
        return None
    try:
        return json.loads(base64.b64decode(s))
    except Exception:
        return None


class Facilitator:
    """HTTP client of an x402 facilitator (POST /verify, POST /settle, GET /supported)."""

    def __init__(self, url: str, timeout: float = 40.0):
        self.url = url.rstrip("/")
        self.timeout = timeout

    def _call(self, path: str, body=None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.url + path, data=data, headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:  # 400 carries a JSON answer too
            return json.loads(e.read() or b"{}")

    async def supported(self) -> dict:
        return await asyncio.to_thread(self._call, "/supported")

    async def settle(self, payload: dict, requirements: dict) -> dict:
        body = {"x402Version": X402_VERSION, "paymentPayload": payload, "paymentRequirements": requirements}
        return await asyncio.to_thread(self._call, "/settle", body)


def sign_webhook(secret: str, body: str, t: Optional[int] = None) -> str:
    t = int(time.time()) if t is None else t
    mac = hmac.new(secret.encode(), f"{t}.{body}".encode(), hashlib.sha256).hexdigest()
    return f"t={t},v1={mac}"


def verify_webhook(secret: str, header: Optional[str], body: Union[str, bytes], tolerance: int = 300, now: Optional[int] = None) -> bool:
    """Checks the Kaptra-Signature header of an invoice.paid webhook."""
    m = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", header or "")
    if not m:
        return False
    t = int(m.group(1))
    if abs((int(time.time()) if now is None else now) - t) > tolerance:
        return False
    if isinstance(body, bytes):
        body = body.decode()
    want = hmac.new(secret.encode(), f"{t}.{body}".encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, m.group(2))


def _post_webhook(url: str, secret: str, event: dict) -> None:
    body = json.dumps(event)
    for i in range(3):
        try:
            req = urllib.request.Request(url, data=body.encode(), headers={"content-type": "application/json", "kaptra-signature": sign_webhook(secret, body)})
            with urllib.request.urlopen(req, timeout=10):
                return
        except Exception:
            time.sleep(2 ** i)


Scope = dict
ASGIApp = Callable[[Scope, Callable, Callable], Awaitable[None]]


class KaptraPaywall:
    """ASGI middleware: charges for the paths listed in routes."""

    def __init__(
        self,
        app: ASGIApp,
        pay_to: str,
        facilitator: Union[str, Facilitator],
        routes: Dict[str, Price],
        network: Optional[str] = None,
        description: Optional[str] = None,
        service_name: Optional[str] = None,
        max_timeout_seconds: int = 120,
        webhook: Optional[Tuple[str, str]] = None,
        on_paid: Optional[Callable[[dict], Awaitable[None]]] = None,
        public_url: Optional[str] = None,
    ):
        self.app = app
        self.pay_to = pay_to
        self.fac = Facilitator(facilitator) if isinstance(facilitator, str) else facilitator
        self.routes = routes
        self.network = network
        self.description = description
        self.service_name = service_name
        self.timeout = max_timeout_seconds
        self.webhook = webhook
        self.on_paid = on_paid
        self.public_url = public_url

    async def _network(self) -> str:
        if not self.network:
            sup = await self.fac.supported()
            kinds = [k for k in sup.get("kinds", []) if k.get("scheme") == SCHEME and str(k.get("network", "")).startswith("cosmos:")]
            if not kinds:
                raise RuntimeError("facilitator does not support Kaptra")
            self.network = kinds[0]["network"]
        return self.network

    async def __call__(self, scope: Scope, receive, send):
        if scope["type"] != "http" or scope["path"] not in self.routes:
            return await self.app(scope, receive, send)
        price = self.routes[scope["path"]]
        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        base_url = self.public_url or f"{scope.get('scheme', 'http')}://{headers.get('host', 'localhost')}"
        qs = scope.get("query_string", b"").decode()
        url = base_url.rstrip("/") + scope["path"] + (f"?{qs}" if qs else "")
        base = {"scheme": SCHEME, "network": await self._network(), "amount": price.amount, "asset": price.asset,
                "payTo": self.pay_to, "maxTimeoutSeconds": self.timeout}
        resource = {k: v for k, v in {"url": url, "description": self.description, "serviceName": self.service_name}.items() if v}

        async def ask(error: Optional[str] = None):
            pr = {"x402Version": X402_VERSION, "resource": resource,
                  "accepts": [dict(base, extra={"invoiceId": "inv_" + secrets.token_urlsafe(16), "validUntil": int(time.time()) + self.timeout})]}
            if error:
                pr["error"] = error
            body = json.dumps(pr).encode()
            await send({"type": "http.response.start", "status": 402, "headers": [
                (b"content-type", b"application/json"), (H_REQUIRED.encode(), _b64(pr).encode()),
                (b"access-control-expose-headers", f"{H_REQUIRED}, {H_RESPONSE}".encode())]})
            await send({"type": "http.response.body", "body": body})

        raw = headers.get(H_SIGNATURE.lower()) or headers.get("x-payment")
        payload = _unb64(raw)
        if not isinstance(payload, dict):
            return await ask("malformed PAYMENT-SIGNATURE header" if raw else None)
        acc = payload.get("accepted") or {}
        extra = acc.get("extra") or {}
        inv, until = extra.get("invoiceId"), extra.get("validUntil")
        if not isinstance(inv, str) or not _INVOICE_RE.match(inv) or not isinstance(until, int):
            return await ask("missing invoice id")
        if any(acc.get(k) != base[k] for k in ("scheme", "network", "amount", "asset", "payTo")):
            return await ask("the payment does not match the current price")
        # a fresh settlement id per request: one payment sent twice is served once
        requirements = dict(base, extra={"invoiceId": inv, "validUntil": until, "settlementId": "stl_" + secrets.token_urlsafe(16)})
        s = await self.fac.settle(payload, requirements)
        if not s.get("success"):
            msg = s.get("errorReason", "settle failed") + (f": {s['errorMessage']}" if s.get("errorMessage") else "")
            return await ask(msg)

        paid = {"invoiceId": inv, "payer": s.get("payer", ""), "amount": price.amount, "asset": price.asset,
                "transaction": s.get("transaction", ""), "network": s.get("network", ""), "resource": url}
        scope["kaptra_payment"] = paid
        if self.webhook:
            event = {"type": "invoice.paid", "created": int(time.time()), "data": paid}
            asyncio.get_running_loop().run_in_executor(None, _post_webhook, self.webhook[0], self.webhook[1], event)
        if self.on_paid:
            await self.on_paid(paid)
        response_header = _b64(s).encode()

        async def send_with_receipt(message):
            if message["type"] == "http.response.start":
                message = dict(message, headers=list(message.get("headers", [])) + [
                    (H_RESPONSE.encode(), response_header),
                    (b"access-control-expose-headers", f"{H_REQUIRED}, {H_RESPONSE}".encode())])
            await send(message)

        await self.app(scope, receive, send_with_receipt)
