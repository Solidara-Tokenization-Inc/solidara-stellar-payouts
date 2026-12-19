# Solidara Payouts

**Rent and dividends for tokenized real estate on Stellar, paid to every holder and claimed with a passkey.**

An issuer deposits USDC once. Everyone who holds the property token at that moment gets their share, pro rata. Investors collect it with Face ID or a fingerprint: no wallet app, no seed phrase, no network fee. The compliance rules that already govern the token (identity verification, freezes) are checked again when the money moves, not only when the token moves.

Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) (December 2026) on top of [Solidara](https://solidara.live), our tokenization platform. Runs on **Stellar testnet**.

![Investor statement: rent due, claim with Face ID](docs/screenshots/3-due.png)

## Who it is for

- **Issuers of real-world assets** (a rental property, a fund, a revenue share) who need to pay holders on a schedule without exporting a cap table, running a payout script, or paying one transfer per holder.
- **Their investors**, who should not need to understand wallets to collect what they are owed.

According to the [Full Orbit brief](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail), real-world assets on Stellar grew from about $785 million to more than $5 billion in 2026. Every one of them has to distribute income. This is the piece that does it on-chain, inside the token's own compliance rules.

## How it works

The OpenZeppelin RWA token (ERC-3643 style) runs every mint, transfer and burn through a compliance contract, which calls registered **modules** on three hooks and hands them each wallet's balance *before* the change. Solidara Payouts is one of those modules.

```
issuer (manager) ──deposit 300 TUSDC──▶ PayoutsContract ──acc += 300 / eligible supply──┐
                                   ▲                                          │
token ─mint/transfer/burn─▶ compliance ─on_created/on_transfer/on_destroyed──┘ settles the
                                                                              wallet's earnings
investor (passkey smart account) ──claim──▶ PayoutsContract ──checks──▶ token.is_frozen(holder)
                                                         └────────────▶ identity_verifier.verify_identity(holder)
                                                         └──pays────────▶ TUSDC to the holder
```

- **No snapshot, no Merkle tree, no loop over holders.** Each deposit raises one accumulator (payout per token unit, 1e18 fixed point). Each wallet carries a debt equal to `balance × accumulator` as of its last balance change; what it has earned since is the difference. The hooks settle that the instant a balance changes, so a deposit costs the same with 3 holders or 30,000.
- **Compliance on the way out.** `claim` panics if the wallet is frozen or fails identity verification. Nothing is lost: the share stays in the pool and keeps adding up until the hold is lifted.
- **Issuer push.** `push` pays a list of holders without waiting for them, skipping frozen or unverified wallets, and wallets that cannot receive the payout asset (for example a deauthorized trustline), instead of failing the batch.
- **Treasury exclusion.** Units the issuer still holds can be excluded, so unsold inventory does not dilute investors. Exclusion is tracked through the same hooks.
- **Lost wallets.** A wallet recovered through the token's `recover_balance` (a `Recovery` transfer) takes its unpaid payouts with it, as long as the lost wallet still holds units (the token skips the hooks when it holds none). A `Forced` transfer (seizure) leaves what was earned with the old holder.
- **Safety rails.**
  - Deposits, claims and pushes all stop unless the module is on all three hooks and the token still routes through the compliance contract the module is bound to (otherwise balance changes could go unseen).
  - Only a manager (the issuer) can deposit, and only when at least one whole unit of the token is eligible, so nobody can inflate the accumulator over a dust supply.
  - Every payout is checked against that token's own pool, so one token's holders can never be paid from another token's funds.
  - Excluded wallets carry no debt, so a large treasury never enters the multiplication.
  - The payout asset is locked after the first deposit, all arithmetic is checked (an overflow reverts rather than miscounts), and rounding remainders carry to the next deposit.
- **Passkeys.** Investors' wallets are OpenZeppelin smart accounts made with [Smart Account Kit](https://github.com/stellar/smart-account-kit) and authorized by a WebAuthn passkey (secp256r1, verified on-chain). `claim` only needs `holder.require_auth()`, so the passkey signs it. A small relayer in the demo server pays the network fee from its own account, which holds no roles and no tokens. It sponsors exactly two things: `claim` on the payouts contract, and deploying a smart account from the accepted account build. It refuses any source-account authorization (which its own signature would satisfy), refuses a call that carries no wallet signature, refuses if simulation adds or changes authorizations, and caps the fee ([`web/server/relay.ts`](web/server/relay.ts), tested in [`relay.test.ts`](web/server/relay.test.ts)).

Code: [`contracts/payouts/src/contract.rs`](contracts/payouts/src/contract.rs) (module), [`storage.rs`](contracts/payouts/src/storage.rs) (the ledger math), [`test.rs`](contracts/payouts/src/test.rs).

## What is new, and what was already there

Only work done during the hackathon is meant to be scored, so here is the line:

| Part | Status |
|---|---|
| `contracts/payouts` (the payouts compliance module and its 21 tests) | **New** (Dec 19 2026) |
| `scripts/deploy-testnet.sh`, `scripts/write-web-env.sh`, `scripts/demo.sh` | **New**. The deploy script is adapted from Solidara's November Stellar deploy script. |
| `web/` (passkey investor statement, issuer console, demo server and fee relayer, JS claim signer, e2e test) | **New** |
| `vendor/oz-rwa-*` | **Pre-existing, unchanged**: OpenZeppelin Stellar Contracts v0.8.0 RWA examples (MIT, `vendor/LICENSE-OPENZEPPELIN`) as Solidara deployed them in November 2026 (the token and compliance take several managers). Used to test against the real token and to deploy a complete stack. |

### What is mocked or demo-only

- **KYC is a stand-in.** "Create a passkey" triggers `/api/onboard`, which deploys an identity, signs KYC and AML claims with a demo claim key, registers the wallet and mints 100 units. In production, Solidara issues those claims after a real identity check; the on-chain checks are the same.
- **TUSDC is a test dollar** issued by the deploy script, so anyone can run the demo without a faucet. The module works with any Stellar Asset Contract (USDC, EURC, PYUSD and so on).
- **The issuer console signs with the demo issuer key on the server**, and only answers requests from the same machine (or ones carrying `ISSUER_DEMO_CODE`, if you set one). In production the issuer signs with their own wallet.
- **Identities are held by the platform** (owner = the issuer account), as an ERC-3643 agent would.
- The contracts are **not audited**.

## Running on Stellar testnet

| | |
|---|---|
| Payouts module | [`CDDTF7OWZOMVBKVPXCO3BVMEUQNCOF5S54W3O4QY4DVXMYNY6HZ7MQYH`](https://stellar.expert/explorer/testnet/contract/CDDTF7OWZOMVBKVPXCO3BVMEUQNCOF5S54W3O4QY4DVXMYNY6HZ7MQYH) |
| Token: Harbor Street Duplex (HSD) | [`CAUVUN76RYE2YPNXOUZVS5HSIWAM7B7C6546KVBFRV3F7I6JDXBFBHUP`](https://stellar.expert/explorer/testnet/contract/CAUVUN76RYE2YPNXOUZVS5HSIWAM7B7C6546KVBFRV3F7I6JDXBFBHUP) |
| Payout asset: TUSDC | [`CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR`](https://stellar.expert/explorer/testnet/contract/CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR) |
| Every other contract and account | [`deployments/testnet.json`](deployments/testnet.json) |

Transactions from the scripted scenario (all in `deployments/testnet.json`):

| Step | Transaction |
|---|---|
| December rent, 1,000 TUSDC, treasury excluded | [`135c681f42e6b7422cbe6d66138241d053dfafa4cdacc3bee3a3c29c705834cb`](https://stellar.expert/explorer/testnet/tx/135c681f42e6b7422cbe6d66138241d053dfafa4cdacc3bee3a3c29c705834cb) |
| Alice claims 750 TUSDC | [`e4f6c06bc82f1efe83016183335561890de26938d75bc8694660e4d62b1ce00e`](https://stellar.expert/explorer/testnet/tx/e4f6c06bc82f1efe83016183335561890de26938d75bc8694660e4d62b1ce00e) |
| Bob frozen (his claim is rejected, the push skips him) | [`10ee85e6d2fba3b6a2186c6b6c5ae15b430fad816662b8fd20478c40ab6fd8e5`](https://stellar.expert/explorer/testnet/tx/10ee85e6d2fba3b6a2186c6b6c5ae15b430fad816662b8fd20478c40ab6fd8e5) |
| Bob unfrozen, issuer pushes his 250 TUSDC | [`237f46eb856bd120324cf9229cce5861b61ac5a2f87c84d32e721da10ef2c616`](https://stellar.expert/explorer/testnet/tx/237f46eb856bd120324cf9229cce5861b61ac5a2f87c84d32e721da10ef2c616) |
| A passkey wallet claims its rent (signed with a passkey, fee paid by the relayer) | [`788f37d54b11af96e55cb07aa5e6d5ab24344d7bf41e762eddac3e6034e9b070`](https://stellar.expert/explorer/testnet/tx/788f37d54b11af96e55cb07aa5e6d5ab24344d7bf41e762eddac3e6034e9b070) |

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
cargo test -p solidara-payouts               # 21 tests, against the real OZ token + compliance
./scripts/deploy-testnet.sh                  # prints the plan; add --execute to deploy and run the scenario
./scripts/deploy-testnet.sh --execute        # writes deployments/testnet.json; fails loudly if a check fails
./scripts/write-web-env.sh                   # writes web/.env (git-ignored) from your sp-admin key
cd web && npm ci
set -a; . ./.env; set +a
npm run test:server                          # relayer refusal rules + JS claim signer matches the Rust one
npm run demo                                 # builds the app and serves it on :8799
npm run e2e                                  # in another terminal: full passkey flow in headless Chromium
```

`npm run e2e` drives the whole investor flow with Chromium's virtual WebAuthn authenticator: create a passkey wallet, get verified and receive units, receive a rent round, claim it with the passkey, see the on-hold state, and open the issuer console. Point `CHROME_PATH` at a Chromium or Chrome binary, or run `npx playwright install chromium` first.

**Environment** (`web/.env`, written by `scripts/write-web-env.sh`):

| Variable | What it is |
|---|---|
| `SP_ADMIN_SECRET` | Your testnet `sp-admin` key: issuer and platform agent. Testnet only. |
| `SP_FEE_SECRET` | The relayer's own testnet fee account (`sp-fee`, created by the script). It holds no roles and no tokens. |
| `SP_CLAIM_KEY_HEX` | The demo claim-signing key the deploy script made (`~/.solidara-payouts-claim.key`). |
| `PORT` | Optional, default `8799`. |
| `ISSUER_DEMO_CODE` | Optional. Lets the issuer console be used from another machine with this code. Without it, the console only answers on this machine. |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Optional, default to public testnet. |
| `RELAYER_FORWARD_URL` | Optional. Forward sponsored calls to another relayer, such as SDF's testnet proxy, after the same allow-list checks. |
| `ACCOUNT_WASM_HASH`, `WEBAUTHN_VERIFIER_ADDRESS` | Optional. Smart Account Kit testnet defaults (stellar-accounts v0.8.0). |

## Limits, stated plainly

- A token has one payout asset. Paying in a second currency needs a second module instance.
- The module must be on all three hooks from the first deposit. If it is ever removed from a hook, deposits, claims and pushes stop rather than paying on stale balances. Re-adding it after transfers went unseen would misattribute earnings within that token's pool (never beyond it), so treat removal as permanent.
- There is no time-weighting: a unit bought just before a deposit earns a full share of it, like a dividend record date at the moment of payment.
- Amounts are 128-bit fixed point. A deposit over a very small eligible supply followed by very large balances can overflow; that reverts the transaction instead of miscounting, and the one-whole-unit minimum keeps it far from real use.
- Holders who earned before an exclusion keep it, and exclusion is not retroactive. Both are deliberate.
- The demo server is a demo: per-IP rate limits, a queue cap, each wallet onboarded once, but no production hardening beyond that. Its issuer key and fee key are testnet keys.
- The deploy script passes the demo claim key to the vendored claim signer on the command line, so it is visible to other users of the same machine while it runs. It is a testnet demo key.

## License

MIT for the new code. `vendor/` keeps OpenZeppelin's MIT license.
