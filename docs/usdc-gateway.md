# USDC gateway: buy dollars with a card, use them on Kaptra

Status: test network. Card purchases run in Stripe's sandbox; the reserve is
on Base Sepolia.

## Why not Noble

Until 2026 Cosmos chains got USDC from Noble over IBC. Circle is ending USDC
on Noble (no new mints since October 2026, full pause on 12 January 2027, no
CCTP V2 there). Native USDC in Cosmos now comes from Injective (CCTP V2).
Stripe's Crypto Onramp sells USDC on Ethereum, Base, Solana, Polygon, Avalanche
and Stellar only, not on any Cosmos chain. So a bridge is needed either way.

Plan: **phase 1** (this) is a Kaptra gateway through Base. **Phase 2** adds
the canonical route Base → CCTP V2 → Injective → IBC → Kaptra, so users can
also bring Circle-issued USDC over IBC; the buy page stays the same.

## How it works

```
card ──Stripe Onramp──▶ USDC on Base ──▶ gateway reserve (hot wallet on Base)
                                              │ gateway service checks the transfer
                                              ▼
            x/gateway: MsgConfirmDeposit (operator) ── mints uusdc to the buyer
withdraw:   MsgRequestWithdrawal (user) ── burns ── queue ── service pays USDC on Base
            MsgCompleteWithdrawal (operator) records the Base tx hash
```

* **Stripe** is merchant of record for the purchase: it checks the card, the
  buyer's identity (KYC) and handles disputes. Kaptra never touches card data.
* **x/gateway** (on chain) keeps the books: every incoming transfer
  (`chain`, `source_tx`) can be credited once, withdrawals are a public queue,
  totals (`deposited`, `withdrawn`, `pending`) are public. Only operators named
  by governance can confirm deposits. Withdrawals can never exceed deposits.
* **gateway service** (`gateway/`, Node): creates onramp sessions, verifies
  Stripe webhooks, checks on Base that the USDC really reached the reserve
  (amount from the Base log, not from Stripe), credits on Kaptra, pays
  withdrawals. It signs each payout and saves its hash before sending, so a
  crash can not pay twice.
* **buy page** (`apps/buy`, buy.kaptra.xyz): card purchase, withdrawal with
  Keplr, live reserve vs. issued dollars.

On the test network the denom is `uusdc`, the same as the faucet's test
dollars, so the exchange and launchpad keep working. Stripe test-mode payments
are credited as chain `stripe-test` (not backed). A production chain serves
`base` only and has no faucet dollars.

## Before mainnet

* Legal: holding USDC for users and paying it out is money transmission in
  most US states (and needs a review in other countries). Get advice for
  Pinnacle Dynamics LLC before real money; Stripe's onramp covers only the sale.
* Stripe: the Crypto Onramp application must be approved; check that Stripe
  accepts delivery to the gateway's own address (`lock_wallet_address`).
* Keys: the Base hot wallet holds the whole reserve. Move most of it to a
  multisig (e.g. Safe) and keep only the daily payout float hot; council and
  operator keys in multisig too.
* Limits: `max_deposit`, `min_withdrawal`, `paused` are governance params.

## Running it

Upgrade an existing network (no reset) and install the service:

```bash
# every server: build the new binary next to the running one
bash deploy/server-upgrade.sh build
# first server: service + keys, then the upgrade proposal with the operator
bash deploy/server-gateway.sh install
bash deploy/server-gateway.sh propose-upgrade
# every server: swap the binary when the chain stops at the upgrade height
bash deploy/server-upgrade.sh switch v2-gateway
# afterwards, first server: page and subdomain, then the Stripe keys
bash deploy/server-apps.sh https://kaptra.xyz kaptra-testnet-1
bash deploy/server-subdomains.sh kaptra.xyz
bash deploy/server-gateway.sh stripe
```

Stripe dashboard: add a webhook endpoint
`https://buy.kaptra.xyz/api/gateway/stripe-webhook` with the events
`crypto.onramp_session.updated` and `checkout.session.completed`.

Fund the reserve on Base Sepolia from Circle's faucet (faucet.circle.com) and
a little Base Sepolia ETH for gas, both to the address `server-gateway.sh
status` prints.

Tests: `go test ./x/gateway/...`, `cd gateway && npm test`,
`scripts/gateway-e2e.sh` (local chain + service), and
`scripts/gateway-upgrade-test.sh` (rehearses the v2-gateway upgrade).

## Real USDC on Base without Stripe (deposit addresses)

Since 2026-12-08 the gateway also takes real USDC on Base directly, from any
wallet or exchange, without a card. It runs next to the USDT payment node and
works the same way (`gateway/src/baseusdc.mjs`):

* **Token:** `factory/<gateway>/kusdc` (KUSDC), minted only for USDC that
  arrived on Base. Faucet test dollars (`uusdc`) are a different coin, so no one
  can pay out real USDC with free ones. No chain upgrade is needed.
* **Deposits:** each Kaptra address gets its own Base address, derived from the
  deposit seed on the server and the Kaptra address (path
  `m/44'/60'/7'/a'/b'`, `a`,`b` from sha256 of the address). The service reads
  USDC `Transfer` logs to those addresses through the Base node (QuickNode),
  waits `USDC_CONFIRMATIONS` (5) blocks and mints KUSDC 1:1, once per log.
  Then it moves the USDC into the hot wallet with `transferWithAuthorization`
  (EIP-3009) signed by the deposit key; the hot wallet pays the gas, so deposit
  addresses never need ETH.
* **Withdrawals:** send KUSDC to the gateway's Kaptra address with the memo
  `withdraw base 0x...`. The hot wallet pays amount minus `USDC_WITHDRAW_FEE`
  (0.1); the tokens are burned once the payout is final. Above
  `USDC_MAX_WITHDRAW` (200) per payout or `USDC_DAILY_CAP` (1000) a day the
  payout waits for `usdc-approve`. Bad memo, failed payout or rejection: the
  KUSDC go back.
* **Reserve check:** KUSDC in circulation must not exceed the USDC on the hot
  wallet plus deposit addresses not swept yet; otherwise nothing is minted or
  paid out (`usdc-status` shows it). One Base transaction at a time, signed and
  saved before sending, so a crash never pays twice.
* **Keys:** `USDC_HOT_KEY` and `USDC_DEPOSIT_MNEMONIC` are generated on the
  server in `/etc/kaptra/gateway.env` and never leave it. Back them up offline.
  The hot wallet needs a little ETH on Base for gas (0.002 ETH lasts long).
* **Before lifting the limits:** most of the reserve goes to a 2-of-3 Safe; the
  hot wallet keeps only the daily payout float.

```bash
bash deploy/server-gateway.sh install              # updates the service code
bash deploy/server-gateway.sh usdc-setup            # asks for the QuickNode URL (hidden)
bash deploy/server-gateway.sh usdc-status
```
