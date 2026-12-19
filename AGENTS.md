# AGENTS.md

Instructions for an agent (or a judge) running this project.

- Network: Stellar **testnet** only. Keys are created by the scripts (`stellar keys`, Friendbot-funded). Never use mainnet keys here.
- One command: `./scripts/demo.sh`, then open http://localhost:8799 (investor) and http://localhost:8799/issuer (issuer).
- Contract tests: `cargo test -p solidara-payouts` (23 tests).
- Server tests: `cd web && npm run test:server` (relayer refusal rules, signature-expiry check, claim signer).
- Full passkey flow: with the demo running, `cd web && npm run e2e` (headless Chromium, virtual WebAuthn authenticator).
- Deployed IDs and transaction hashes: `deployments/testnet.json` (rewritten when you deploy your own stack).
- New code for the hackathon: `contracts/payouts`, `scripts/`, `web/`. `vendor/` is unchanged OpenZeppelin v0.8.0 RWA example code, used for tests and the deploy.
- Secrets: `web/.env` and `~/.solidara-payouts-claim.key` are local and git-ignored. Do not commit them.
- The issuer console (`/api/issuer/*`) answers a browser on this machine talking to it directly only when `ISSUER_LOCAL=1` (set by `scripts/write-web-env.sh`); otherwise it needs `ISSUER_DEMO_CODE`. Remove `ISSUER_LOCAL` behind a reverse proxy.
