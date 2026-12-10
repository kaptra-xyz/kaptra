"""Unit tests with a fake facilitator: python3 -m unittest discover -s tests"""
import asyncio
import base64
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from kaptra_pay import KaptraPaywall, Price, sign_webhook, verify_webhook  # noqa: E402


class FakeFacilitator:
    def __init__(self):
        self.settled = []

    async def supported(self):
        return {"kinds": [{"x402Version": 2, "scheme": "exact", "network": "cosmos:test-1"}]}

    async def settle(self, payload, req):
        if req["extra"]["invoiceId"] in [r["extra"]["invoiceId"] for r in self.settled]:
            return {"success": False, "errorReason": "invalid_transaction_state", "transaction": "", "network": req["network"]}
        self.settled.append(req)
        return {"success": True, "payer": "kptr1payer", "transaction": "ABC", "network": req["network"]}


async def app(scope, receive, send):
    body = json.dumps({"answer": 42, "paid": scope.get("kaptra_payment", {}).get("payer")}).encode()
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": body})


def call(mw, path, headers=()):
    out = {}

    async def receive():
        return {"type": "http.request", "body": b""}

    async def send(m):
        if m["type"] == "http.response.start":
            out["status"], out["headers"] = m["status"], {k.decode(): v.decode() for k, v in m["headers"]}
        else:
            out["body"] = json.loads(m["body"])

    scope = {"type": "http", "path": path, "headers": [(k.lower().encode(), v.encode()) for k, v in headers], "query_string": b""}
    asyncio.run(mw(scope, receive, send))
    return out


class PaywallTest(unittest.TestCase):
    def setUp(self):
        self.fac = FakeFacilitator()
        self.mw = KaptraPaywall(app, pay_to="kptr1shop", facilitator=self.fac, routes={"/answer": Price.kptr("0.5")})

    def test_free_path(self):
        self.assertEqual(call(self.mw, "/free")["status"], 200)

    def test_flow(self):
        r = call(self.mw, "/answer")
        self.assertEqual(r["status"], 402)
        req = r["body"]["accepts"][0]
        self.assertEqual((req["amount"], req["asset"], req["network"]), ("500000", "ukptr", "cosmos:test-1"))
        self.assertEqual(json.loads(base64.b64decode(r["headers"]["PAYMENT-REQUIRED"])), r["body"])

        payload = {"x402Version": 2, "accepted": req, "payload": {"transaction": "dHg="}}
        h = [("PAYMENT-SIGNATURE", base64.b64encode(json.dumps(payload).encode()).decode())]
        ok = call(self.mw, "/answer", h)
        self.assertEqual(ok["status"], 200)
        self.assertEqual(ok["body"]["paid"], "kptr1payer")
        self.assertIn("PAYMENT-RESPONSE", ok["headers"])
        self.assertEqual(call(self.mw, "/answer", h)["status"], 402, "replay")

        cheap = dict(req, amount="1")
        h2 = [("PAYMENT-SIGNATURE", base64.b64encode(json.dumps(dict(payload, accepted=cheap)).encode()).decode())]
        self.assertIn("does not match", call(self.mw, "/answer", h2)["body"]["error"])

    def test_price(self):
        self.assertEqual(Price.kptr("2"), Price("2000000", "ukptr"))
        self.assertEqual(Price.kptr("0.000001"), Price("1", "ukptr"))
        with self.assertRaises(ValueError):
            Price.kptr("1.2345678")

    def test_webhook(self):
        body = '{"type":"invoice.paid"}'
        h = sign_webhook("s", body, t=1000)
        self.assertTrue(verify_webhook("s", h, body, now=1100))
        self.assertFalse(verify_webhook("x", h, body, now=1100))
        self.assertFalse(verify_webhook("s", h, body, now=5000))


if __name__ == "__main__":
    unittest.main()
