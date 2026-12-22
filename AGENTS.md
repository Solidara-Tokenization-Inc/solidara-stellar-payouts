# AGENTS.md

Instructions for an agent (or a judge) running this project.

- Network: Stellar **testnet** only. Keys are created by the scripts (`stellar keys`, Friendbot-funded). Never use mainnet keys here.
- Live demo (testnet): https://payouts.solidara.live (issuer code is in the DoraHacks submission).
- One command: `./scripts/demo.sh`, then open http://localhost:8799 (investor) and the issuer link the server prints (http://localhost:8799/issuer#code=…).
- Contract tests: `cargo test -p solidara-payouts` (28 tests: 23 for the payouts module, 5 for it next to the investor rules).
- Server tests: `cd web && npm run test:server` (relayer refusal rules, signature-expiry check, claim signer).
- Full passkey flow: with the demo running, `cd web && npm run e2e` (headless Chromium, virtual WebAuthn authenticator).
- Deployed IDs and transaction hashes: `deployments/testnet.json` (rewritten when you deploy your own stack); the investor-rules token: `deployments/testnet-rules.json` (`scripts/deploy-rules-testnet.sh --execute`, after the main deploy).
- New code for the hackathon: `contracts/payouts`, `scripts/`, `web/`. `vendor/` is OpenZeppelin v0.8.0 RWA example code, used for tests and the deploy. The token, compliance and identity registry sources were adapted in November so they take several managers; the three compliance modules added on Dec 22 are unchanged apart from `Cargo.toml` (version pinned, also built as a library), and the identity registry's `Cargo.toml` also builds a library now.
- Secrets: `web/.env` and `~/.solidara-payouts-claim.key` are local and git-ignored. Do not commit them.
- The issuer console (`/api/issuer/*`) always needs `ISSUER_DEMO_CODE` (made by `scripts/write-web-env.sh`, kept in `web/.env`). The server prints the link `/issuer#code=…`; `npm run e2e` reads the code from `web/.env`.
