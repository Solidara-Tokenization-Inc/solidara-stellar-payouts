# AGENTS.md

Instructions for an agent (or a judge) running this project.

- Network: Stellar **testnet** only. Keys are created by the scripts (`stellar keys`, Friendbot-funded). Never use mainnet keys here.
- One command: `./scripts/demo.sh`, then open http://localhost:8799 (investor) and http://localhost:8799/issuer (issuer).
- Contract tests: `cargo test -p solidara-payouts` (16 tests).
- Server test: `cd web && npm run test:server`.
- Full passkey flow: with the demo running, `cd web && npm run e2e` (headless Chromium, virtual WebAuthn authenticator).
- Deployed IDs and transaction hashes: `deployments/testnet.json` (rewritten when you deploy your own stack).
- New code for the hackathon: `contracts/payouts`, `scripts/`, `web/`. `vendor/` is unchanged OpenZeppelin v0.8.0 RWA example code, used for tests and the deploy.
- Secrets: `web/.env` and `~/.solidara-payouts-claim.key` are local and git-ignored. Do not commit them.
