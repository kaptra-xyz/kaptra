# Security policy

## Supported versions

Kaptra is on a public testnet. Security fixes go to the `main` branch and are
rolled out to the testnet through on-chain software upgrades.

## Reporting a vulnerability

Please do not open a public issue for a vulnerability.

- Use GitHub's **Report a vulnerability** button on the Security tab of this
  repository (private vulnerability reporting), or
- email **security@kaptra.xyz**.

Include the affected component (chain module, app, service or script), the
version or commit, steps to reproduce and the impact you expect. We acknowledge
reports within 3 business days and keep you informed until a fix is released.
We will credit you in the release notes unless you prefer otherwise.

## Scope

In scope: the chain (`app/`, `x/`, `crypto/`, `cmd/`), the browser apps
(`apps/`, `dex-ui/`), the services (`gateway/`, `review/`, `payments/`,
`agents/`, `games/`) and the deployment scripts (`deploy/`).

Out of scope: third-party dependencies (report upstream), social engineering,
denial of service by traffic volume, and findings that need a compromised
validator or operator key.

## Disclosure

Please give us a reasonable time to fix the issue before public disclosure. For
consensus-critical bugs we coordinate the upgrade with validators first.
