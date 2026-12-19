# Solidara Payouts

**Rent and dividends for tokenized real estate on Stellar, paid to every holder and claimed with a passkey.**

An issuer deposits USDC once. Everyone who holds the property token at that moment gets their share, pro rata. Investors collect it with Face ID or a fingerprint: no wallet app, no seed phrase, no network fee. The compliance rules that already govern the token (identity verification, freezes) are checked again when the money moves, not only when the token moves.

Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) (December 2026) on top of [Solidara](https://solidara.live), our tokenization platform. Runs on **Stellar testnet**.

![Investor statement: rent due, claim with Face ID](docs/screenshots/3-due.png)

## Who it is for

- **Issuers of real-world assets** (a rental property, a fund, a revenue share) who need to pay holders on a schedule without exporting a cap table, running a payout script, or paying one transfer per holder.
- **Their investors**, who should not need to understand wallets to collect what they are owed.

Tokenized funds and treasuries on Stellar passed $5 billion this year. Every one of them has to distribute income. This is the piece that does it on-chain, inside the token's own compliance rules.

## How it works

The OpenZeppelin RWA token (ERC-3643 style) runs every mint, transfer and burn through a compliance contract, which calls registered **modules** on three hooks and hands them each wallet's balance *before* the change. Solidara Payouts is one of those modules.

```
issuer ──deposit 300 TUSDC──▶ PayoutsContract ──acc += 300 / eligible supply──┐
                                   ▲                                          │
token ─mint/transfer/burn─▶ compliance ─on_created/on_transfer/on_destroyed──┘ settles the
                                                                              wallet's earnings
investor (passkey smart account) ──claim──▶ PayoutsContract ──checks──▶ token.is_frozen(holder)
                                                         └────────────▶ identity_verifier.verify_identity(holder)
                                                         └──pays────────▶ TUSDC to the holder
```

- **No snapshot, no Merkle tree, no loop over holders.** Each deposit raises one accumulator (payout per token unit, 1e18 fixed point). Each wallet carries a debt equal to `balance × accumulator` as of its last balance change; what it has earned since is the difference. The hooks settle that the instant a balance changes, so a deposit costs the same with 3 holders or 30,000.
- **Compliance on the way out.** `claim` panics if the wallet is frozen or fails identity verification. Nothing is lost: the share stays in the pool and keeps adding up until the hold is lifted.
- **Issuer push.** `push` pays a list of holders without waiting for them, skipping frozen or unverified wallets instead of failing the batch.
- **Treasury exclusion.** Units the issuer still holds can be excluded, so unsold inventory does not dilute investors. Exclusion is tracked through the same hooks.
- **Lost wallets.** A wallet recovered through the token's `recover_balance` (a `Recovery` transfer) takes its unpaid payouts with it. A `Forced` transfer (seizure) leaves what was earned with the old holder.
- **Safety rails.** Deposits refuse unless the module is on all three hooks and the token still routes through the compliance contract the module is bound to (otherwise balance changes could go unseen). The payout asset is locked after the first deposit. All arithmetic is checked, rounding remainders carry to the next deposit, and the books never promise more than the pool holds.
- **Passkeys.** Investors' wallets are OpenZeppelin smart accounts made with [Smart Account Kit](https://github.com/stellar/smart-account-kit) and authorized by a WebAuthn passkey (secp256r1, verified on-chain). `claim` only needs `holder.require_auth()`, so the passkey signs it. A small relayer in the demo server pays the network fee, and only for calls to this demo's contracts or for creating a smart account.

Code: [`contracts/payouts/src/contract.rs`](contracts/payouts/src/contract.rs) (module), [`storage.rs`](contracts/payouts/src/storage.rs) (the ledger math), [`test.rs`](contracts/payouts/src/test.rs).

## What is new, and what was already there

Only work done during the hackathon is meant to be scored, so here is the line:

| Part | Status |
|---|---|
| `contracts/payouts` (the payouts compliance module and its 16 tests) | **New** (Dec 19 2026) |
| `scripts/deploy-testnet.sh`, `scripts/write-web-env.sh`, `scripts/demo.sh` | **New**. The deploy script is adapted from Solidara's November Stellar deploy script. |
| `web/` (passkey investor statement, issuer console, demo server and fee relayer, JS claim signer, e2e test) | **New** |
| `vendor/oz-rwa-*` | **Pre-existing, unchanged**: OpenZeppelin Stellar Contracts v0.8.0 RWA examples (MIT, `vendor/LICENSE-OPENZEPPELIN`) as Solidara deployed them in November 2026 (the token and compliance take several managers). Used to test against the real token and to deploy a complete stack. |

### What is mocked or demo-only

- **KYC is a stand-in.** "Create a passkey" triggers `/api/onboard`, which deploys an identity, signs KYC and AML claims with a demo claim key, registers the wallet and mints 100 units. In production, Solidara issues those claims after a real identity check; the on-chain checks are the same.
- **TUSDC is a test dollar** issued by the deploy script, so anyone can run the demo without a faucet. The module works with any Stellar Asset Contract (USDC, EURC, PYUSD and so on).
- **The issuer console signs with the demo issuer key on the server.** In production the issuer signs with their own wallet.
- **Identities are held by the platform** (owner = the issuer account), as an ERC-3643 agent would.
- The contracts are **not audited**.

## Running on Stellar testnet

| | |
|---|---|
| Payouts module | [`CBRKB2KY4C47ZSNDQODWKILXQGX5UCF35JCD55XG6PGRF5GXL74IB4DP`](https://stellar.expert/explorer/testnet/contract/CBRKB2KY4C47ZSNDQODWKILXQGX5UCF35JCD55XG6PGRF5GXL74IB4DP) |
| Token: Harbor Street Duplex (HSD) | [`CCQENJ646TXON7PI47XAYIYH56WPZOJJDOD7Y5BC3A3OS5H5T7YQKKE5`](https://stellar.expert/explorer/testnet/contract/CCQENJ646TXON7PI47XAYIYH56WPZOJJDOD7Y5BC3A3OS5H5T7YQKKE5) |
| Payout asset: TUSDC | [`CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR`](https://stellar.expert/explorer/testnet/contract/CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR) |
| Every other contract and account | [`deployments/testnet.json`](deployments/testnet.json) |

Transactions from the scripted scenario (all in `deployments/testnet.json`):

| Step | Transaction |
|---|---|
| December rent, 1,000 TUSDC, treasury excluded | [`0e0ca5d743c985666a54a5e5ccab98958a4ddb6d5abc9b045432fd74e2cb80da`](https://stellar.expert/explorer/testnet/tx/0e0ca5d743c985666a54a5e5ccab98958a4ddb6d5abc9b045432fd74e2cb80da) |
| Alice claims 750 TUSDC | [`0b17cb1c3477c0b65d2b26fc42e498eb058ab639fc828a4ed17e7a2599c6afd0`](https://stellar.expert/explorer/testnet/tx/0b17cb1c3477c0b65d2b26fc42e498eb058ab639fc828a4ed17e7a2599c6afd0) |
| Bob frozen (his claim is rejected, push skips him) | [`430a45eb414a7e0098d6271ea9ac1ea5c330ecdc9045a86fb5237225d6662a37`](https://stellar.expert/explorer/testnet/tx/430a45eb414a7e0098d6271ea9ac1ea5c330ecdc9045a86fb5237225d6662a37) |
| Bob unfrozen, issuer pushes his 250 TUSDC | [`070770b6eac9a857bfdc2bca6b5be1611c00fd0a0d56b2e790e556ac5a9314c7`](https://stellar.expert/explorer/testnet/tx/070770b6eac9a857bfdc2bca6b5be1611c00fd0a0d56b2e790e556ac5a9314c7) |
| A passkey wallet claims its rent (signed with a passkey, fee paid by the relayer) | [`371499fb9b2458ce1262caf4621457e10952d0acdc3020a24a49fd6cbdb7687a`](https://stellar.expert/explorer/testnet/tx/371499fb9b2458ce1262caf4621457e10952d0acdc3020a24a49fd6cbdb7687a) |

## How to run

**You need:** Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (23 or later), Node.js 20+, Python 3, and OpenSSL. Everything runs on testnet with keys the scripts create for you (funded by Friendbot). No secrets are needed or stored in this repo.

**One command:**

```bash
./scripts/demo.sh
```

It builds the contracts, deploys a complete fresh stack to testnet with your own `sp-*` keys on the first run (about 5 minutes; it prints each check as it passes), writes `web/.env`, installs and builds the web app, and starts it at **http://localhost:8799**. Passkeys need a secure context, and `localhost` counts. Open `/` for the investor statement and `/issuer` for the issuer console. Pay a round from the issuer console, then claim it on the statement.

**Step by step:**

```bash
stellar contract build                       # all contracts → target/wasm32v1-none/release
cargo test -p solidara-payouts               # 16 tests, against the real OZ token + compliance
./scripts/deploy-testnet.sh                  # prints the plan; add --execute to deploy and run the scenario
./scripts/deploy-testnet.sh --execute        # writes deployments/testnet.json; fails loudly if a check fails
./scripts/write-web-env.sh                   # writes web/.env (git-ignored) from your sp-admin key
cd web && npm ci
set -a; . ./.env; set +a
npm run test:server                          # JS claim signer is byte-identical to the Rust one
npm run demo                                 # builds the app and serves it on :8799
npm run e2e                                  # in another terminal: full passkey flow in headless Chromium
```

`npm run e2e` drives the whole investor flow with Chromium's virtual WebAuthn authenticator: create a passkey wallet, get verified and receive units, receive a rent round, claim it with the passkey, see the on-hold state, and open the issuer console. Point `CHROME_PATH` at a Chromium or Chrome binary, or run `npx playwright install chromium` first.

**Environment** (`web/.env`, written by `scripts/write-web-env.sh`):

| Variable | What it is |
|---|---|
| `SP_ADMIN_SECRET` | Your testnet `sp-admin` key: issuer, platform agent and relayer fee payer. Testnet only. |
| `SP_CLAIM_KEY_HEX` | The demo claim-signing key the deploy script made (`~/.solidara-payouts-claim.key`). |
| `PORT` | Optional, default `8799`. |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Optional, default to public testnet. |
| `RELAYER_FORWARD_URL` | Optional. Forward sponsored calls to another relayer, such as SDF's testnet proxy, after the same allow-list checks. |
| `ACCOUNT_WASM_HASH`, `WEBAUTHN_VERIFIER_ADDRESS` | Optional. Smart Account Kit testnet defaults (stellar-accounts v0.8.0). |

## Limits, stated plainly

- A token has one payout asset. Paying in a second currency needs a second module instance.
- The module must be on all three hooks from the first deposit. If it is ever removed from a hook, deposits stop rather than paying on stale balances. Re-adding it after transfers went unseen would misattribute earnings, so treat removal as permanent.
- Holders who earned before an exclusion keep it, and exclusion is not retroactive. Both are deliberate.
- The demo server is a demo: one testnet signing key, no rate limiting, no production hardening. It only refuses to onboard the same wallet twice at once.

## License

MIT for the new code. `vendor/` keeps OpenZeppelin's MIT license.
