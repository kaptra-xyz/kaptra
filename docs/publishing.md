# Publishing the libraries and registering the network

## Libraries (npm and PyPI)

| Package | Source | What it is |
|---|---|---|
| `kaptra-agent` (npm) | `agents/ts` | library and MCP wallet for AI agents (`npx kaptra-mcp`) |
| `kaptra-pay` (npm) | `payments/ts` | x402: server paywall, facilitator, paying fetch |
| `kaptra-pay` (PyPI) | `payments/python` | x402 paywall for FastAPI/Starlette, webhook verification |

The `@kaptra` npm scope is taken, so the packages are unscoped.

They are published by `.github/workflows/publish-libs.yml` (Actions → Publish
libraries → Run workflow, or a `libs-v0.1.0` tag). One-time setup:

1. **npm.** On npmjs.com: Access Tokens → Generate New Token → Granular, read and
   write on the packages. In GitHub: Settings → Secrets and variables → Actions →
   New repository secret `NPM_TOKEN`. After the first release you can switch each
   package to Trusted publishing (GitHub Actions, workflow `publish-libs.yml`) and
   delete the token.
2. **PyPI.** On pypi.org: Account settings → Publishing → Add a new pending
   publisher: project `kaptra-pay`, this repository, workflow `publish-libs.yml`,
   environment `pypi`. No token needed.

## Keplr, Leap and the Cosmos chain registry

- The `kaptra.xyz` pages (network, exchange, tokens, launchpad) offer to add the
  network to Keplr and Leap themselves; the registry is not required for that.
- The registry entry is in `chain-registry/testnets/kaptratestnet/` (`chain.json`,
  `assetlist.json`, PNG and SVG logo). Rebuild it after changing `web/site.json`:
  `python3 web/chain_registry.py`. The files validate against the registry schemas.
- To submit: fork github.com/cosmos/chain-registry, add the files under
  `testnets/kaptratestnet/` (and the images under `testnets/kaptratestnet/images/`),
  and open a pull request `Add Kaptra Testnet (kaptra-testnet-1)`.
- Reviewers check that RPC/REST respond and that the code is public (`codebase.git_repo`).
- Keplr keeps its own list for mainnets: github.com/chainapsis/keplr-chain-registry.
