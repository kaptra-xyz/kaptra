"""A paid API in plain ASGI (works the same with FastAPI's app.add_middleware).

    KAPTRA_PAY_TO=kptr1... KAPTRA_FACILITATOR=http://127.0.0.1:4020 \
      uvicorn examples.server:app --port 4031
"""
import json
import os

from kaptra_pay import KaptraPaywall, Price


async def api(scope, receive, send):
    paid = scope.get("kaptra_payment") or {}
    body = json.dumps({"answer": 42, "paidBy": paid.get("payer"), "lang": "python"}).encode()
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": body})


app = KaptraPaywall(
    api,
    pay_to=os.environ["KAPTRA_PAY_TO"],
    facilitator=os.environ.get("KAPTRA_FACILITATOR", "http://127.0.0.1:4020"),
    routes={"/answer": Price.kptr("0.25")},
    description="One answer from the demo AI (Python)",
)
