# Protected transfer (second key, x/guard)

A protected transfer reaches the receiver frozen. It becomes the receiver's
money only when the sender's **second key** confirms it, and then it is final:
nobody (sender, guardian, receiver, Kaptra) can take it back. Without a
confirmation in time it goes back to the sender by itself.

## How it works

1. The owner turns it on once: a guard with a second key (`confirmer`), an
   address whose key lives on another device (a phone's Secure Enclave, a
   second wallet). The window is the guard's `transfer_delay` (60 s to 30
   days; the wallet suggests 15 minutes).
2. Every transfer from that account is a `MsgScheduleSend`: the coins move to
   the guard module and wait. The receiver sees it with
   `GET /kaptra/guard/v1/incoming/{address}` (`needs_confirm: true`).
3. The second key sends `MsgConfirm{owner, transfer_id}`: paid at once, final
   (event `guard_transfer_confirmed`).
4. No confirmation before `release_at`: the coins go back to the sender at the
   end of that block (event `guard_transfer_expired`).
5. The owner, the guardian or the second key may cancel before confirmation
   (`MsgCancel`); the receiver may reject (`MsgReject`). Both send the coins back.

The second key lists what waits for it with
`GET /kaptra/guard/v1/confirming/{confirmer}`; one transfer by id:
`GET /kaptra/guard/v1/transfer/{id}`.

## Why a second key and not a server code (TOTP)

The confirmation is a signature checked by every validator. No Kaptra server
holds a secret or can approve or block a transfer, and the feature works if
our servers are down. A one-time code from an authenticator app would need a
server that checks the code and signs for the user, which would make that
server a custodian and a single point of attack.

## What it protects against

- **Stolen main key / seed phrase**: plain sends are refused for a guarded
  account; transfers without the second key expire. Changes to the guard or
  the key asked by the main key wait 7 days (`UnconfirmedChangeDelay`) unless
  the second key confirms them, and the second key can cancel them. The fee,
  the one thing that leaves without a delay, is limited: KPTR only, at most
  twice the highest gas price, 1,000,000 gas per block.
- **A swapped change**: the second key confirms a change by its id
  (`change_id`), so a thief with the main key cannot put another change in the
  place of the one the second key looked at.
- **Wrong address or a hurried payment**: the sender has the whole window to
  cancel.
- **The receiver is not cheated by the sender**: until it is confirmed the
  money is not in the receiver's balance and cannot be spent; the wallet says
  "not final, do not hand over goods". Shops, x402 payments and the exchange
  count only final money. An account can refuse protected transfers
  altogether (`MsgSetReceivePolicy{refuse_protected: true}`): senders must
  then pay it with final transfers.

## What it does not do

- It is not escrow and not a chargeback: after confirmation there is no way
  back, also not for fraud.
- It does not protect against a thief who holds both keys, or an owner who is
  talked into confirming.
- A lost second key: plain transfers stop until the guard is removed, which
  takes 7 days with the main key alone (or the guardian's recovery).
- A hostile second key (or guardian) can cancel that removal every time. The
  way out is `MsgRemoveGuard{without_second_key: true}`: the guard goes after
  30 days and only the main key can cancel it. The other side of it: a thief
  who holds the main key can ask for the same, so an owner who sees such a
  request must cancel it within the 30 days, or move the coins with both keys.
  A new account key (rotation or recovery) ends the request.

## CLI

```
kaptrad tx guard set 900 --confirmer <phone-address> --from me
kaptrad tx guard send <to> 100000000ukptr --from me
kaptrad q guard confirming <phone-address>
kaptrad tx guard confirm <my-address> <id> --from phone
kaptrad tx guard confirm <my-address> 0 --change-id <id> --from phone   # a waiting change
kaptrad tx guard remove --without-second-key --from me                  # 30 days
kaptrad tx guard cancel <my-address> 0 --exit --from me                 # stop that
kaptrad tx guard reject <id> --from receiver
kaptrad tx guard receive-policy true --from shop
kaptrad q guard incoming <address>
```

Mainnet (`kaptra-mainnet-1`) has it from genesis; a running testnet gets it
with the `v15-confirm` upgrade (fills the receiver index).

The limits on fees, `change_id` and `without_second_key` come with the
`v18-market-guard-fixes` upgrade.
