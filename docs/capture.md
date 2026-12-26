# Capture and forward (x/capture)

Kaptra means *capture and forward*: capture a document, a photo or a
product batch as a fingerprint, have its parties sign it, and forward the
rights it carries from one holder to the next. The module is the common base
for the everyday uses listed below; the document, the picture and any
personal data never go on chain.

## What is stored

A **record** holds:

| field | meaning |
|---|---|
| `hash` | sha256 of the document (32 bytes) |
| `kind` | short label: `contract`, `receipt`, `certificate`, `ticket`, `parcel`, `batch`, `photo`... |
| `meta_hash` | optional sha256 of the title and details the parties keep |
| `slots` | 0 to 8 parties who must sign (`max_slots`), each with a role |
| `status` | OPEN, COMPLETE, DECLINED, CANCELLED, REVOKED (EXPIRED is reported by queries) |
| `holder` | who holds the rights now (starts as the creator) |
| `transferable` / `revocable` | may the rights be forwarded / may the issuer revoke it |

Each signed **slot** keeps the time, the sha256 of the picture of the
handwritten signature the app drew on the page (`mark_hash`), and optionally
an outside legal signature made next to the Kaptra one (`evidence_type`, for
example `efirma-mx`, and the sha256 of that signature package). The package
itself stays with the parties: a government certificate carries the person's
name and tax id.

## Messages

| message | who | effect |
|---|---|---|
| `MsgCapture` | anyone | new record; with no slots it is complete at once (proof that the document existed) |
| `MsgSign` | the slot's signer | signs; must send the same `hash` (signs the very document the app showed); the last signature completes the record |
| `MsgDecline` | the slot's signer | the record is closed as DECLINED |
| `MsgCancel` | creator | withdraws an open record |
| `MsgForward` | holder | hands the rights of a complete, transferable record on; history is kept |
| `MsgRevoke` | creator | revokes a complete, revocable record (a diploma, a licence) |

Queries: `record`, `by-hash` (scan or drop a file, hash it, look it up),
`by-signer` (the wallet's "to sign" list), `by-holder`, `forwards`.

## Invitations by QR code

When the creator does not know a party's account (the realtor knows there is
a witness, not which wallet they use), the slot holds an ed25519
**invitation key** instead. Its private seed travels only in the QR code or
the link, in the URL fragment (`https://kaptra.xyz/c/?id=<id>#s=<slot>&k=<seed>`),
which browsers never send to a server. To claim the slot, the signer's app
signs `InviteSignBytes(chain_id, id, slot, signer_address)` with the seed.
Because the signature binds the signer's own address, someone who copies the
transaction from the mempool can not take the slot.

## No coins needed

People never need KPTR: the service grants gas with x/feegrant, limited to the
capture messages, and a new account can sign at once:

    kaptrad tx feegrant grant <service> <person> --spend-limit 2000000ukptr \
      --allowed-messages /kaptra.capture.v1.MsgSign
    kaptrad tx capture sign --id 1 --slot 0 --hash <sha256> --fee-granter <service> --from person

## Product batches

A maker records one batch per transaction: the record hash is the Merkle root
of the units, each unit leaf being `sha256("kaptra-unit/v1\0" || serial || 0 || secret)`
with a random 16-byte secret printed only on that unit's label. A
counterfeiter who knows serial numbers can not make valid codes. The SDK
(`capture/ts`, `batchTree`, `verifyUnit`) builds the root and the proofs.

## Upgrade

`v14-capture` adds the module to the running network; a new store only, no
migration. Rehearsal: `OLD=... NEW=... ./scripts/capture-upgrade-test.sh`.
On the servers: `deploy/server-upgrade.sh build`, `propose v14-capture`,
`switch v14-capture` as for earlier upgrades.

## Legal note (Mexico)

A Kaptra record proves *when* a fingerprint existed and *which accounts*
signed it. For full legal weight in Mexico the parties can also sign with
their SAT e.firma (advanced electronic signature, Código de Comercio arts.
89 to 114), and the operator can obtain a NOM-151-SCFI-2016 *constancia de
conservación* for the same hash from an accredited certification service
provider (PSC). A blockchain timestamp alone is not a NOM-151 constancia.
