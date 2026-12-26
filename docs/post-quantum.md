# Post-quantum protection

A large quantum computer could forge the elliptic-curve signatures most chains
use today (secp256k1, ed25519). Kaptra accounts can already sign with
signatures such a computer cannot forge, and a stolen key no longer has to mean
lost funds.

| What | Where | Status |
|---|---|---|
| ML-DSA-44 accounts (FIPS 204, lattice-based) | `crypto/mldsa44` | live on mainnet |
| SLH-DSA-SHA2-128s accounts (FIPS 205, hash-based only) | `crypto/slhdsa` | live on mainnet |
| New key, same address (classic to post-quantum) | `x/guard` `MsgRotateKey` | live on mainnet |
| Transfers that wait and can be cancelled, guardian, recovery | `x/guard` | live on mainnet |
| Telegram / web wallet: post-quantum key on the same address, Safe, guardian view | `apps/app` | in the web wallet |
| iPhone wallet: same post-quantum key, same address | not in this repository | code ready |
| Only post-quantum signers from a height | `PQ_ONLY_HEIGHT` build flag | off |
| Validator block signatures | CometBFT ed25519 | not post-quantum yet, see below |
| p2p links between nodes | CometBFT (X25519 + ed25519 node keys) | not post-quantum |

## Keys

| Scheme | Public key | Signature | Seed | Verify gas |
|---|---|---|---|---|
| secp256k1 (classic) | 33 B | 64 B | 32 B | 1000 |
| ML-DSA-44 | 1312 B | 2420 B | 32 B | 3000 |
| SLH-DSA-SHA2-128s | 32 B | 7856 B | 48 B | 5000 |

Both post-quantum schemes sign with the FIPS context string `kaptra`. The
address of a new post-quantum account is `SHA-256(public key)[0:20]`.
Signature and key bytes are also paid for through the per-byte transaction
size cost, and the larger key makes every account read and write cost more, so
a post-quantum transfer costs about 170 000 gas instead of about 70 000.

SLH-DSA is the backup: its security rests on SHA-256 alone, so if a weakness is
ever found in the lattice math of ML-DSA, accounts can move to SLH-DSA keys
with the same `rotate-key` step.

## The wallet

Settings → Quantum protection. The ML-DSA seed comes from the recovery words:

    seed = HMAC-SHA512(key = "kaptra mldsa44", data = BIP-39 seed of the words)[0:32]

so nothing new has to be written down, and `kaptrad pq recover <name>` gives the
same key on a computer (test vector in `crypto/mldsa44/mldsa44_test.go`,
`apps/app/core/test/core.test.mjs` and the iPhone `PostQuantumTests.swift`).

Two ways, the first one recommended:

1. **Protect this address.** One transaction signed by the classic key
   (`MsgRotateKey`) puts the ML-DSA key into the account. Address, coins and
   history stay; the network accepts only the new key from then on. The wallet
   reads the key type from the account, so a wallet restored from the words on
   another device (Telegram or iPhone) switches by itself.
2. **New post-quantum address**: the address is the hash of the ML-DSA key, and
   the wallet offers to move every coin from the classic address in one transfer.

**Safe** (Settings → Safe) turns on x/guard for the account in use: transfer
delay (1 h, 24 h, 3 days, 7 days), an optional guardian and the guardian's
recovery delay (30 or 90 days). With the Safe on, *Send* becomes a waiting
transfer; waiting transfers and changes are listed with *Cancel*; turning the
Safe off waits for the delay. The exchange and launchpad pages are refused with
a clear message while the Safe is on (a guarded account signs only x/guard
messages). **I am a guardian** lists the accounts that named this wallet and
lets it cancel their waiting transfers and changes.

Pages that ask the wallet to sign (exchange, launchpad, deposit) build their
transaction for a classic key. For a post-quantum account the wallet puts its
ML-DSA key into the AuthInfo, adds 200 000 gas and the fee for it, signs, and
returns the AuthInfo it signed (`kaptra-embed.js` hands it to the page).

## x/guard

```bash
# protect an account: transfers wait 1 hour; bob may cancel, and may give the
# account a new key after 7 days if the owner lost theirs
kaptrad tx guard set 3600 --guardian <bob> --recovery-delay 604800 --from alice

kaptrad tx guard send <to> 100000000ukptr --from alice    # paid out after 1 hour
kaptrad query guard account <alice>                      # waiting transfers and change
kaptrad tx guard cancel <alice> <id> --from alice|bob     # coins go back
kaptrad tx guard cancel <alice> 0 --from alice|bob        # stop the waiting change
kaptrad tx guard remove --from alice                      # waits 1 hour too

# move an account to a post-quantum key, keep the address
kaptrad pq keygen alice-pq                  # or --scheme slh-dsa
kaptrad tx guard rotate-key "$(kaptrad pq pubkey alice-pq)" --from alice
kaptrad pq sign unsigned.json alice-pq --signer <alice> > signed.json

# the guardian, when the owner lost the key
kaptrad tx guard recover <alice> "$(kaptrad pq pubkey new-key)" --from bob
```

Rules:

- A new guard applies at once (it only makes the account safer). Changing or
  removing it, and a new key for a guarded account, wait for the current
  transfer delay; the owner and the guardian can each stop a waiting change.
- A guarded account signs only `x/guard` messages, and the bank refuses any
  other way out of it (exchange orders, agent budgets, authz): coins leave only
  as waiting transfers or fees.
- Transfer delay 60 s to 30 days; recovery delay 0 (guardian cannot recover) or
  between the transfer delay and 365 days; at most 100 waiting transfers.
- A rotated account's new key is accepted although it does not hash to the
  address, because it is the key stored in the account (`app/ante_guard.go`).
  The old key cannot sign for the account any more.
- REST: `/kaptra/guard/v1/account/{address}`, `/kaptra/guard/v1/guarding/{guardian}`.

The design follows the account rules of Starknet's post-quantum L1
(delayed transfers, guardian recovery, keys changed without a new address),
built on the Cosmos SDK.

## Validator signatures: what is possible

Today every validator signs blocks with an ed25519 key (CometBFT 0.38 through
Cosmos SDK 0.53). A quantum computer that can break ed25519 could forge votes of
a validator whose public key it knows, and validator public keys are public.
Nothing in this repository can change that on its own, and we do not claim it.

What exists upstream (checked 13 Dec 2026):

- CometBFT v0.38.26 (Aug 2026), the version Kaptra runs, can decode ML-DSA-65
  keys and verify their signatures, but Cosmos SDK 0.53 cannot register such a
  validator key (`crypto/codec/cmt.go` knows only ed25519 and secp256k1).
- Cosmos SDK v0.55 (Nov 2026, with CometBFT v0.40) adds ML-DSA-65 validator
  consensus keys and accounts, a larger default block size for the bigger
  signatures, and `MsgRotateConsPubKey`, which changes a validator's consensus
  key without making a new validator.

So the honest path is: move Kaptra to SDK v0.55 / CometBFT v0.40 in one network
upgrade (a large migration with its own rehearsal and review), then each
validator rotates its consensus key to ML-DSA-65. Until then, block signatures
stay classical. The p2p links between nodes are also classical; they carry
public block data, so the main risk there is impersonation of a node, not
stolen funds.

What already protects money today, independent of validator keys: accounts
(ML-DSA-44 or SLH-DSA), keys changed in place, and the Safe. A validator's
*operator* account (the one that receives rewards and votes) is a normal
account and can be moved to an ML-DSA key with the same `MsgRotateKey`.

## Tests

```bash
go test ./crypto/... ./app/ ./x/guard/...
cd apps/app/core && npm test
OLD=<kaptrad of the running network> NEW=<kaptrad with v12-pq-guard> ./scripts/pq-guard-upgrade-test.sh
```
