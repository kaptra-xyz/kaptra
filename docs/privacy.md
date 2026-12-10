# Private transfers in Kaptra: design

Status: design proposal, no code yet. How to add Zcash-style private transfers
(Orchard, Halo 2) to the network, and in what order.

## Goals

- A user or agent can move KPTR (later USDC) into a shielded pool. Transfers
  inside the pool do not reveal sender, recipient or amount.
- Withdrawals from the pool to a public address are always visible.
- The 1 billion KPTR cap stays verifiable: the chain knows how much is in the
  pool in total, but not who owns it.
- No trusted setup: hence Halo 2 over IPA, as in Zcash Orchard.
- Agent budgets (`x/agent`) stay public. Privacy is for owners, not agent keys.

## How it works (Orchard design)

1. A **note** is a "banknote" inside the pool: recipient address, amount, asset
   and randomness. Only its commitment goes on chain, into a Merkle tree.
2. **Spending** reveals the note's nullifier: the chain sees that some note was
   spent, but not which one.
3. A **Halo 2 proof** shows that the note is in the tree, the sender knows its
   key, the nullifier is correct, and inputs equal outputs.
4. An **encrypted memo** for the recipient travels in the transaction; the
   recipient finds their notes by scanning with a viewing key.
5. A **viewing key** can be given to an auditor or accountant: it sees
   everything but cannot spend. This covers regulatory requirements.

## Turnstile (protection against hidden inflation)

If a flaw is found in the scheme, someone could create money inside the pool
unnoticed. The module therefore keeps a public `pool_balance` counter:

- shielding adds the deposited amount;
- unshielding subtracts it;
- nobody can withdraw more than the pool holds.

So a proof bug cannot raise total KPTR above the cap. Zcash uses the same
technique. The cap check in `x/emission` is extended: public balances plus
`pool_balance` must not exceed 1 billion.

## Integration with the Cosmos SDK (Go)

Halo 2 is written in Rust; the Kaptra node is Go.

| Option | Pros | Cons |
|---|---|---|
| **A. Verify through the Rust library via cgo** | Reuses audited Orchard code (`orchard`, `halo2_proofs`), no custom cryptography | Node build needs Rust; determinism must be watched |
| B. Rewrite Halo 2 verification in Go | Pure Go | Huge effort, high risk, needs its own audit |
| C. Another proof system in Go (gnark, PLONK/Groth16) | Native Go | Needs a trusted setup or a custom scheme; leaves the proven Orchard design |

Recommendation: **option A**. Other projects already do this (e.g. Aligned
Layer's cgo wrapper for Halo 2 verification, `operator/halo2ipa`). Verifying a
proof takes a fraction of a second on every validator.

Module `x/shielded`:

- `MsgShield`: public KPTR → note in the pool (turnstile +).
- `MsgShieldedTransfer`: an Orchard-format bundle: proof, nullifiers, new
  commitments, encrypted memos, binding signature.
- `MsgUnshield`: note → public address (turnstile −).
- State: commitment tree (depth 32), nullifier set, recent roots (100-block
  window), `pool_balance` per asset.
- Fees are paid publicly from the bundle's `value_balance` or from a public account.

## Quantum resistance

Halo 2 and Orchard rely on elliptic curves (Pallas/Vesta), which a quantum
computer could break. Therefore:

- the turnstile limits the damage to what is in the pool;
- long term, move to hash-based proofs (STARKs). A "pool version" field is
  reserved so a new pool can be opened and funds migrated.

## Plan

1. **Specification** (2–3 weeks): bundle format (Orchard or simplified),
   chain-specific constants (domain separation "kaptra"), `kptrz1...` addresses.
2. **Rust library `libkaptra_shielded`** (1–2 months): bundle verification and
   proving for wallets, exposed through a C ABI.
3. **Go module `x/shielded`** (1–2 months): messages, tree, nullifiers,
   turnstile, gas; localnet tests.
4. **Wallet** (in parallel): `kaptrad shielded` CLI and agent library support;
   note sync with a viewing key.
5. **External audit** before mainnet. Enable on testnet first with a low pool cap.

## Open questions

- Regulation in the chosen jurisdiction: pool deposit limits or mandatory
  viewing keys for licensed providers may be required.
- Whether to allow USDC in the pool depends on the issuer's terms.
- Whether agents need a private mode or owner privacy is enough.
