#!/usr/bin/env bash
# Shared settings for the local Kaptra scripts.
set -euo pipefail

BIN="${BIN:-kaptrad}"
CHAIN_ID="${CHAIN_ID:-kaptra-local-1}"
DENOM="ukptr"
KEYRING="--keyring-backend test"
GAS_FLAGS="--gas auto --gas-adjustment 1.5 --gas-prices 0.0025${DENOM}"

# Token allocation, in ukptr (1 KPTR = 1,000,000 ukptr). Total = 1,000,000,000 KPTR.
TOTAL_SUPPLY=1000000000000000      # 1,000,000,000 KPTR - the hard cap
RESERVE=500000000000000            #   500,000,000 KPTR - staking reward reserve (emission module)
VALIDATOR_BALANCE=1000000000000    #     1,000,000 KPTR - per validator
VALIDATOR_STAKE=900000000000       #       900,000 KPTR - self-delegation per validator
COUNCIL_BALANCE=1000000000         #         1,000 KPTR - licensing council (allowlist admin)
APPLICANT_BALANCE=10000000000      #        10,000 KPTR - a would-be validator for the demo
FAUCET_BALANCE=10000000000000      #    10,000,000 KPTR - test-token faucet for the website

require_bin() {
  if ! command -v "$BIN" >/dev/null 2>&1; then
    echo "error: '$BIN' not found. Run 'make install' first (and make sure \$(go env GOPATH)/bin is in PATH)." >&2
    exit 1
  fi
}

# portable in-place sed (GNU and macOS)
sedi() { sed -i.bak "$@"; rm -f "${@: -1}.bak"; }

# make blocks and governance fast enough for local experiments
tune_genesis() {
  local genesis="$1"
  sedi 's/"voting_period": "172800s"/"voting_period": "60s"/; s/"expedited_voting_period": "86400s"/"expedited_voting_period": "30s"/' "$genesis"
}

tune_node() {
  local home="$1"
  sedi 's/^timeout_commit = .*/timeout_commit = "2s"/' "$home/config/config.toml"
  sedi 's/^minimum-gas-prices = .*/minimum-gas-prices = "0.0025ukptr"/' "$home/config/app.toml"
  # let the local web interface (dex-ui) talk to the node from the browser
  sedi 's/^cors_allowed_origins = .*/cors_allowed_origins = ["*"]/' "$home/config/config.toml"
  sedi 's/^enabled-unsafe-cors = .*/enabled-unsafe-cors = true/' "$home/config/app.toml"
}
