# Scheme: `exact` on Cosmos, invoice profile (optional)

Status: draft follow-up to x402 PR 3788 (`exact` on Cosmos). Not for submission until PR 3788 lands.

## Summary

This profile is an optional variant of `exact` on Cosmos for chains that have an
invoice-payment module: a message that moves funds to a payee and records the
pair `(payee, invoiceId)` in chain state, refusing a second payment of the same
pair in DeliverTx.

Everything in the base scheme applies, with three changes:

1. The resource server names the payment with an `invoiceId` in `extra`.
2. The transaction carries one invoice-payment message instead of a `MsgSend`.
3. The claim is keyed by the invoice instead of the transaction hash, and the
   chain answers "was this invoice paid?" for reconciliation and expiry.

What the chain adds: at most one payment per `(payTo, invoiceId)`, ever, across
every node, facilitator and resource server, with no shared store. What it does
not add: it does not stop one payment from being *served* twice. A client that
sends the same payload to two instances at once gets two settlements that both
see the same included transaction. The claim from the base scheme's Settlement
section is still required; this profile only changes its key and how it is
reconciled.

## Network

As in the base scheme. A facilitator advertises the profile in `/supported`:

```json
{ "x402Version": 2, "scheme": "exact", "network": "cosmos:<chain-id>",
  "extra": { "profile": "invoice", "invoiceMsg": "<type URL>" } }
```

`invoiceMsg` is the type URL of the chain's invoice-payment message (or a list
of them, see Delegated payments). A client that does not know the type URL
uses the base scheme.

## PaymentRequirements

As in the base scheme, plus in `extra`:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `profile` | string | yes | `"invoice"` |
| `invoiceId` | string | yes | 1 to 128 printable ASCII characters (0x21 to 0x7E), chosen by the resource server for this paid request and unique per `payTo` |
| `validUntil` | integer | yes | Unix seconds. The chain refuses the payment after this block time. At most `maxTimeoutSeconds` from when the requirements were issued |

`extra.settlementId` is kept, as in the base scheme. It can't be replaced by
`invoiceId`: a stateless resource server learns the invoice id back from the
client's `accepted`, so two requests carrying the same payment carry the same
invoice id. Only a settlement id the server picks per request tells them apart.

A resource server MUST NOT reuse an `invoiceId` for a different paid request to
the same `payTo`. A random id of at least 96 bits, or an HMAC of the request
under a server key, meets this. A resource server that must recover across its
own restarts stores the `invoiceId` with the request before it settles, as the
base scheme does with the settlement id.

## PaymentPayload `payload` Field

As in the base scheme (`{ "transaction": "<base64 TxRaw>" }`), except that the
body holds exactly one invoice-payment message whose fields are:

| Message field | Must equal |
|---|---|
| payee | `payTo` |
| invoice id | `extra.invoiceId` |
| amount | exactly `amount` of `asset`, and nothing else |
| valid until | `extra.validUntil` |
| payer | the signer's account |

## Verification

Steps 1 to 3 and 5 to 11 of the base scheme apply unchanged. Step 4 becomes:

4. The body holds exactly one message and no extension options. The message is
   the chain's invoice-payment message (`invoiceMsg`), and its payee, invoice
   id, amount and valid-until match the table above
   (`..._message`, `..._recipient_mismatch`, `..._amount_mismatch`,
   `invalid_exact_cosmos_payload_invoice_mismatch`,
   `invalid_exact_cosmos_payload_valid_until_mismatch`).

And one step is added:

4a. `validUntil` is not in the past at the latest block time, and not more than
    `maxTimeoutSeconds` past the time the requirements were issued, allowing a
    few seconds of clock skew (`invalid_exact_cosmos_payload_expired`).

Simulation (step 10) now also refuses an invoice already paid. That failure is
reported as `invalid_exact_cosmos_invoice_already_paid`.

## Settlement

The base scheme's Settlement, Settling and Routing sections apply, with these
changes.

**The claim key** is `(network, payTo, invoiceId)` instead of
`(network, transaction hash)`. The claim records the settlement id, the intent
(as in the base scheme) and the transaction hash it was created for.

Why this key: the chain lets at most one transaction pay a given
`(payTo, invoiceId)`, so a claim on the invoice covers every encoding of the
payment, and every other payment of it, not just one hash.

**Settling, step 2.** The claim exists with a different settlement id, intent
or transaction hash: fail with `invalid_exact_cosmos_settlement_claimed`,
naming no transaction. All three the same is the original caller retrying:
reconcile it.

**Reconcile.** In addition to `GetTx` by hash, the settling party may ask the
chain directly whether the invoice is paid (for Kaptra:
`kaptra.payments.v1.Query/Payment` with `merchant` and `invoice_id`), which
returns the receipt: payer, amount, height and time.

- A receipt whose transaction is this claim's: mark the claim settled.
- No receipt, and the block time is past `validUntil`: no transaction can pay
  this invoice any more. Mark the claim failed. This replaces the base
  scheme's sequence and `timeout_height` reasoning, and holds even if the
  payer signed other transactions for the same invoice.
- No receipt and still within `validUntil`: rebroadcast the same bytes and
  keep polling, as in the base scheme.

**Recovery without the claim store.** If the claim store is lost, the chain
still answers whether each invoice was paid and by which transaction. It does
not say which requests were served. A resource server that served a request
records that next to its `invoiceId`.

## Delegated payments (optional)

A chain may offer a second invoice message signed by an agent key that spends
from an owner's on-chain budget (per-payment limit, daily limit, allowed
payees, expiry), with the owner as payer. The profile treats it as the same
message with one more field: the signer is the agent, and step 5's signer check
applies to the agent's account. The fee may be granted by the owner (and by no
one else), since the owner pays for the invoice anyway; simulation checks the
grant. `/supported` lists both type URLs in `invoiceMsg`. Budget refusals surface in simulation as `insufficient_funds` or a
chain-specific reason.

## Conformance

The base scheme's four cases, run with two settling instances sharing one claim
store and broadcasting through two RPC nodes, plus three for the invoice:

1. Concurrent callers, one payload: exactly one succeeds; the other fails with
   `invalid_exact_cosmos_settlement_claimed`.
2. One caller, two instances: both return the claim's outcome.
3. Crash and retry, before broadcast and after inclusion: a retry returns the
   chain's outcome; a different transaction for the same invoice is refused.
4. Durability: a settled claim stays settled after a restart.
5. Two different transactions paying the same invoice, broadcast through two
   nodes with no claim store between them: the chain includes at most one; the
   other fails in DeliverTx (already paid), and no funds move for it.
6. Expiry: a payment signed with `validUntil` in the past is refused at
   verification and by the chain.
7. Reconciliation after losing the claim store: the chain's receipt for
   `(payTo, invoiceId)` names the transaction that paid it.

## Appendix

### Reference implementation

Kaptra (`cosmos:kaptra-testnet-1`): module `x/payments`, messages
`/kaptra.payments.v1.MsgPayInvoice` and `/kaptra.payments.v1.MsgAgentPayInvoice`,
query `/kaptra.payments.v1.Query/Payment`; facilitator in
`payments/ts/src/facilitator.ts`, all at github.com/kaptra-xyz/kaptra.
Public facilitator: `https://pay.kaptra.xyz/facilitator/supported`.

Status: the facilitator implements this draft, including the signature check
for secp256k1 and ML-DSA-44 keys (base step 9), the signer key (step 5), gas
(step 11) and a file claim store shared by the instances on one host. Unit
tests cover conformance cases 1 to 7 against an in-memory chain, and the
end-to-end test runs against a local network. A multi-host claim store is not
done.

### Fees

The base scheme's sponsored-fee note applies. A chain may take a protocol fee
out of the invoice amount; it advertises it in `extra` (Kaptra: `feeBps`) so
the payee knows the net amount. The payer always pays exactly `amount`.
