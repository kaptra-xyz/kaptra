# Running a Kaptra test network on servers

Kaptra has no Bitcoin-style mining. Blocks are produced by **validators**:
servers that bond (stake) KPTR and take turns signing blocks. Only an address
on the allow list kept by the network council can become a validator.
Validators earn rewards from the reserve and a share of fees, and lose part of
their stake for downtime or double signing.

## Requirements

- A server with **Ubuntu 22.04 or 24.04**: 4+ cores, 16 GB RAM, 500 GB+ NVMe SSD, a static IP.
- SSH access as root (or a sudo user) with a key.
- On your computer: Go 1.25+, `ssh`, `scp` and this repository.

A separate key for Kaptra servers:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/kaptra_ed25519 -C kaptra-deploy
cat ~/.ssh/kaptra_ed25519.pub   # add this line on the server (hosting panel or ~/.ssh/authorized_keys)
```

## First server: creates the network

```bash
./deploy/deploy.sh main <first server IP>
```

The script builds `kaptrad`, uploads it, sets up the firewall and starts the
test network `kaptra-testnet-1` with 4 validators as systemd services
(`kaptrad@0` … `kaptrad@3`). Node 0 is public:

| What | Address |
|---|---|
| RPC (wallets, block explorer) | `http://<IP>:26657` |
| REST API | `http://<IP>:1317` |
| gRPC | `<IP>:9090` |
| P2P (other nodes) | `<IP>:26656` |

Running it again keeps the network. Start over: `./deploy/deploy.sh main <IP> --reset`.
Number of validators on the first server: `--validators N`.

## New validator by invitation (one command)

The first server hands the source code to new validators with an invitation
code (`https://<domain>/api/join/...`), so validators do not need GitHub access.

1. Once, on the first server, from the source folder of what the network runs now:
   ```bash
   bash deploy/server-invite.sh setup <domain>
   ```
   Installs the invitation service (127.0.0.1:8092, nginx `location ^~ /api/join`),
   enables state sync snapshots and publishes the sources of this folder for new validators.
2. For each new validator: `bash deploy/server-invite.sh new --stake 50000 --note partner-1`.
   It prints a one-time code and the command for the partner:
   `curl -fsSL https://<domain>/api/join/script | bash -s -- --invite <code> --moniker partner-1`.
3. The partner runs it as root on a clean Ubuntu 22.04/24.04 (2+ CPU, 4+ GB, port 26656 open).
   The server downloads the sources (only with a valid code), builds `kaptrad`,
   redeems the invitation (the council allow-lists the address, the treasury sends
   the stake plus 10 KPTR), syncs from a snapshot and registers the validator.

Network upgrades: `server-upgrade.sh propose <name>` publishes the upgrade
sources, and the `kaptra-autoupgrade` service on partner servers downloads them
in advance (with the validator's personal token), builds them and switches the
binary at the upgrade height. Manually: `bash deploy/server-invite.sh publish <name>`
from the new code's folder. While an upgrade is scheduled and not yet applied,
`new` issues no invitations (a node without the upgrade handler would halt).

Security: the code is random (144 bits), only its SHA-256 is stored, it is valid
for 7 days (`--days`), can be redeemed once and is bound to one address. Sources
can be downloaded only with a valid code; upgrade sources only with the token of
an admitted validator. `server-invite.sh list`, `revoke <code>`, `revoke open`
(all unused codes).

Default stake: 50,000 KPTR. Rule of thumb for the test network: keep the total
stake outside the first server (900,000) below 450,000, so the first server holds
more than 2/3 of the voting power and the chain keeps producing blocks even if
every other validator is offline.

Dry run on one computer: `BIN=kaptrad ./scripts/validator-join-test.sh`.

## More servers joining as validators

```bash
./deploy/deploy.sh join <new server IP> --main <first server IP> --moniker <name>
```

What happens:
1. A node is installed on the new server; it downloads the genesis from the first server and syncs.
2. An operator key is created and its address printed.
3. On the first server the council allow-lists the address and the treasury sends it 1,000,000 test KPTR for the stake.
4. Once the node catches up it registers as a validator with 900,000 KPTR bonded.

### Without Go on your computer

Copy a source archive to the new server; the server builds `kaptrad` itself:

```bash
# on the new server, from the unpacked archive
bash deploy/server-join-bootstrap.sh --main <first server IP> --moniker <name>
# on the first server (the address from the last line above)
bash deploy/server-admit.sh <operator address> "<name> (testnet)"
# on the new server again
bash deploy/server-join.sh --become-validator --stake 300000000000
```

## Becoming a validator manually (external operators)

1. Start a node: `sudo ./deploy/server-join.sh --main <IP of any node> --moniker <name>`. The script prints the operator address.
2. Send the address to the network council. The council runs `sudo ./deploy/server-admit.sh <address> "<company, license>"` on its node: the address is allow-listed and receives test tokens.
3. Register the validator: `sudo ./deploy/server-join.sh --become-validator`.

Check: `kaptrad query staking validators --node http://<IP>:26657`.

## On the server

```bash
journalctl -u kaptrad@0 -f              # logs on the first server (on a joined server: -u kaptrad)
systemctl restart 'kaptrad@*'           # restart
curl -s localhost:26657/status          # height, sync state
```

The test keys (`council`, `treasury`, `applicant`, `operator`) are stored on the
servers without a password. They are for the test network only: on mainnet the
council keys are a multisig on separate devices.

## Protection

Run `bash deploy/server-guard.sh` on every server: fail2ban bans IPs that probe
for holes (`/.env`, `wp-login`, `*.php`…), guess the admin key or the SSH
password. Details: [docs/ip-guard.md](../docs/ip-guard.md).
