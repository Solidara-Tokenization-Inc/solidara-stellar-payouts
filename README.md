# Solidara Payouts

**Rent and dividends for tokenized real estate on Stellar, paid to every holder and claimed with a passkey.**

An issuer deposits USDC once. Everyone who holds the property token at that moment gets their share, pro rata. Investors collect it with Face ID or a fingerprint: no wallet app, no seed phrase, no network fee. The compliance rules that already govern the token (identity verification, freezes) are checked again when the money moves, not only when the token moves.

Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) (December 2026) on top of [Solidara](https://solidara.live), our tokenization platform. Runs on **Stellar testnet**.

**Live demo: https://payouts.solidara.live** (Stellar testnet). Open it, make a passkey, and you are an investor in the example offering within about 30 seconds. The issuer console (`/issuer`) needs a demo code, which is in our DoraHacks submission; with it you can pay a rent round and watch it arrive on the statement.

![Investor statement: rent due, claim with Face ID](docs/screenshots/3-due.png)

## Who it is for

- **Issuers of real-world assets** (a rental property, a fund, a revenue share) who need to pay holders on a schedule without exporting a cap table, running a payout script, or paying one transfer per holder.
- **Their investors**, who should not need to understand wallets to collect what they are owed.

According to the [Full Orbit brief](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail), real-world assets on Stellar grew from about $785 million to more than $5 billion in 2026. Every one of them has to distribute income. This is the piece that does it on-chain, inside the token's own compliance rules.

## Bonds: coupons, then principal at maturity

The same module runs a bond. `set_terms(token, maturity, principal_per_unit)` gives a token a maturity date and the principal owed per note. Coupons are ordinary `deposit` rounds. On or after the date, `mature` takes exactly `principal_per_unit` for every eligible note from the issuer, shares it pro rata like any payout, and closes the book: no deposits, no second repayment, no new terms. Holders claim principal and any unclaimed coupons in one `claim`; a note bought after maturity carries nothing, and the seller keeps what it was owed. Excluded treasury units are not repaid. 4 tests in `test_bond.rs`.

On Stellar testnet: `scripts/deploy-bond-testnet.sh --execute` deploys "Solidara Example Note 2027" (SNOTE) with its own Payouts instance and runs the scenario (coupon, early repayment refused, principal at maturity, late deposit refused). Addresses and transactions: `deployments/testnet-bond.json`.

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
  - Only a manager (the issuer) can deposit, and only when at least one whole unit of the token is eligible, so an outsider cannot inflate the accumulator over a dust supply, and a deposit that would let a later balance change overflow is refused.
  - Every payout is checked against that token's own pool, so one token's holders can never be paid from another token's funds.
  - Excluded wallets carry no debt, so a large treasury never enters the multiplication.
  - The payout asset is locked after the first deposit, all arithmetic is checked (an overflow reverts rather than miscounts), and rounding remainders carry to the next deposit.
- **Passkeys.** Investors' wallets are OpenZeppelin smart accounts made with [Smart Account Kit](https://github.com/stellar/smart-account-kit) and authorized by a WebAuthn passkey (secp256r1, verified on-chain). `claim` only needs `holder.require_auth()`, so the passkey signs it. A small relayer in the demo server pays the network fee from its own account, which holds no roles and no tokens. It sponsors exactly two things: `claim` on the payouts contract, and deploying a smart account from the accepted account build. It refuses any source-account authorization (which its own signature would satisfy), refuses a call that carries no wallet authorization (the wallet's signature itself is verified by the network during simulation), refuses signatures about to expire, refuses if simulation adds or changes authorizations, and caps the fee ([`web/server/relay.ts`](web/server/relay.ts), tested in [`relay.test.ts`](web/server/relay.test.ts)).

Code: [`contracts/payouts/src/contract.rs`](contracts/payouts/src/contract.rs) (module), [`storage.rs`](contracts/payouts/src/storage.rs) (the ledger math), [`test.rs`](contracts/payouts/src/test.rs).

## What is new, and what was already there

Only work done during the hackathon is meant to be scored, so here is the line:

| Part | Status |
|---|---|
| `contracts/payouts` (the payouts compliance module and its 23 tests) | **New** (Dec 19 2026) |
| `scripts/deploy-testnet.sh`, `scripts/write-web-env.sh`, `scripts/demo.sh` | **New**. The deploy script is adapted from Solidara's November Stellar deploy script. |
| `web/` (passkey investor statement, issuer console, demo server and fee relayer, JS claim signer, e2e test) | **New** |
| `contracts/payouts/src/test_rules.rs` (5 tests), `scripts/deploy-rules-testnet.sh` | **New** (Dec 22 2026): the payouts module next to OpenZeppelin's T-REX investor rules, see [Investor rules](#investor-rules) |
| `vendor/oz-rwa-compliance-country-allow`, `-max-balance`, `-initial-lockup-period` | **Added Dec 22 2026, OpenZeppelin's code**: the v0.8.0 examples of those modules, unchanged except `Cargo.toml` (version pinned, also built as a library for the tests). The identity registry's `Cargo.toml` also builds a library now, for the same reason. |
| `vendor/oz-rwa-*` (the rest) | **Pre-existing, unchanged**: OpenZeppelin Stellar Contracts v0.8.0 RWA examples (MIT, `vendor/LICENSE-OPENZEPPELIN`) as Solidara deployed them in November 2026 (the token, compliance and identity registry take several managers). Used to test against the real token and to deploy a complete stack. |

### What is mocked or demo-only

- **KYC is a stand-in.** "Create a passkey" triggers `/api/onboard`, which deploys an identity, signs KYC and AML claims with a demo claim key, registers the wallet and mints 100 units. In production, Solidara issues those claims after a real identity check; the on-chain checks are the same.
- **TUSDC is a test dollar** issued by the deploy script, so anyone can run the demo without a faucet. The module works with any Stellar Asset Contract (USDC, EURC, PYUSD and so on).
- **The issuer console signs with the demo issuer key on the server**, and every issuer request needs the demo code (`ISSUER_DEMO_CODE`, made by `scripts/write-web-env.sh`). The server prints a link with it, `http://localhost:8799/issuer#code=…`; if you run it under a process manager, that line stays in its logs. It listens on 127.0.0.1 unless you set `HOST`. In production the issuer signs with their own wallet.
- **Identities are held by the platform** (owner = the issuer account), as an ERC-3643 agent would.
- The contracts are **not audited**.

## Running on Stellar testnet

| | |
|---|---|
| Payouts module | [`CDTTMOPXZHPR2CSQSEVMYZGPLM5B5J6SDCFL6C4QHM5JBID3U5ONLB4C`](https://stellar.expert/explorer/testnet/contract/CDTTMOPXZHPR2CSQSEVMYZGPLM5B5J6SDCFL6C4QHM5JBID3U5ONLB4C) |
| Token: Harbor Street Duplex (HSD) | [`CDBRNSS4EJIE2XK2SDM5JBIC5HQLMKDU7C77N23RSPAYMH3E7DNLI6ZP`](https://stellar.expert/explorer/testnet/contract/CDBRNSS4EJIE2XK2SDM5JBIC5HQLMKDU7C77N23RSPAYMH3E7DNLI6ZP) |
| Payout asset: TUSDC | [`CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR`](https://stellar.expert/explorer/testnet/contract/CAELOTS4DH7C2VWCV42W2YD3GWOJA6HMOQ7THE25JA5TCAKVSZCQT6TR) |
| Every other contract and account | [`deployments/testnet.json`](deployments/testnet.json) |

Transactions from the scripted scenario (all in `deployments/testnet.json`):

| Step | Transaction |
|---|---|
| December rent, 1,000 TUSDC, treasury excluded | [`4963cf6937b3eccf83af3d8c685ce1592ec10dfda940338bbc50a0e8b1f99602`](https://stellar.expert/explorer/testnet/tx/4963cf6937b3eccf83af3d8c685ce1592ec10dfda940338bbc50a0e8b1f99602) |
| Alice claims 750 TUSDC | [`3c96254d39c01ded0823273935625a8d6f249460d2047aa57e600826d044940d`](https://stellar.expert/explorer/testnet/tx/3c96254d39c01ded0823273935625a8d6f249460d2047aa57e600826d044940d) |
| Bob frozen (his claim is rejected, the push skips him) | [`98892d59a8214f8ca18496a18b1d8167c0ff4547f041537c4a8b5075a6720ddd`](https://stellar.expert/explorer/testnet/tx/98892d59a8214f8ca18496a18b1d8167c0ff4547f041537c4a8b5075a6720ddd) |
| Bob unfrozen, issuer pushes his 250 TUSDC | [`50fdfba4ed76ec65410f28ce7dc18b617bd051e13f5af25c43c18ce0211cf49c`](https://stellar.expert/explorer/testnet/tx/50fdfba4ed76ec65410f28ce7dc18b617bd051e13f5af25c43c18ce0211cf49c) |
| A passkey wallet claims its rent (signed with a passkey, fee paid by the relayer) | [`a75cd96824459d32a66af699de62e0dd535b22202799f0e8715be930411ba718`](https://stellar.expert/explorer/testnet/tx/a75cd96824459d32a66af699de62e0dd535b22202799f0e8715be930411ba718) |


### Investor rules

The rules an issuer actually needs, added to a second testnet token next to the live demo (the demo token is unchanged): OpenZeppelin's Stellar ports of the T-REX compliance modules (v0.8.0), registered on the token's compliance contract beside the payouts module. The payouts module needs no change for them: a transfer a rule refuses reverts before the payouts ledger moves, and rent keeps reaching holders whose tokens are locked, because claiming isn't a transfer.

| Rule | Contract |
|---|---|
| Token: Harbor Street Duplex · rules (HSDR) | [`CCD4RR75N573CGAELWNKYBMAEEF6XRWUP6IMAYWGFIFC33CFC6EAQYSZ`](https://stellar.expert/explorer/testnet/contract/CCD4RR75N573CGAELWNKYBMAEEF6XRWUP6IMAYWGFIFC33CFC6EAQYSZ) |
| Country allow (reads each investor's residence from the identity registry) | [`CAVI65L36JEKS27HMTGFI37E5IMFXT4K4A3YZWUA4RH4INJ3B6TJVVTM`](https://stellar.expert/explorer/testnet/contract/CAVI65L36JEKS27HMTGFI37E5IMFXT4K4A3YZWUA4RH4INJ3B6TJVVTM) |
| Max balance | [`CAUZWNK2ZXAIA4FVS7NOCG6I3NMZPPL22FTFS5RQLWQI2ZP2FFMWRFTK`](https://stellar.expert/explorer/testnet/contract/CAUZWNK2ZXAIA4FVS7NOCG6I3NMZPPL22FTFS5RQLWQI2ZP2FFMWRFTK) |
| Initial lock-up | [`CD2QAXRUCWAF54T6N77KLONL4GRTD36DNNQNLN6RB3SAAQUZBEDXU4T2`](https://stellar.expert/explorer/testnet/contract/CD2QAXRUCWAF54T6N77KLONL4GRTD36DNNQNLN6RB3SAAQUZBEDXU4T2) |

Run by `scripts/deploy-rules-testnet.sh --execute` (all in [`deployments/testnet-rules.json`](deployments/testnet-rules.json)):

| Step | Transaction |
|---|---|
| Only investors resident in an allowed country may receive (the demo allows 840, where its test investors live) | [`a351bca4390c271ffc137859b8a276b59415b18793c7c193f7ca4573340fdfc8`](https://stellar.expert/explorer/testnet/tx/a351bca4390c271ffc137859b8a276b59415b18793c7c193f7ca4573340fdfc8) |
| No investor may hold more than 100 HSDR (max balance) | [`b2ae28a3099e702754c007d745af2191da6a8a66f76a60cd6705a25aa590191b`](https://stellar.expert/explorer/testnet/tx/b2ae28a3099e702754c007d745af2191da6a8a66f76a60cd6705a25aa590191b) |
| Newly issued HSDR stays locked for 36 ledgers (initial lock-up) | [`19829bd8b4fbe11887cf9aa59cb44a8a1ba784e13d458205a91f34030a90bd4d`](https://stellar.expert/explorer/testnet/tx/19829bd8b4fbe11887cf9aa59cb44a8a1ba784e13d458205a91f34030a90bd4d) |
| Alice gets 60, Bob 90 | [`bff6564b24eb2186ccc2552e8acef3863d68386f39b7c67f774b0e2fd1bedf0a`](https://stellar.expert/explorer/testnet/tx/bff6564b24eb2186ccc2552e8acef3863d68386f39b7c67f774b0e2fd1bedf0a) |
| 150 TUSDC rent deposited | [`65a3473bdd48b96bdc995b8f7476e351c180795135d5e6372b33c3e93605816e`](https://stellar.expert/explorer/testnet/tx/65a3473bdd48b96bdc995b8f7476e351c180795135d5e6372b33c3e93605816e) |
| Alice claims her 60 TUSDC while her tokens are still locked | [`b30ecc145c1d92d6402a68f95f0968cc4897a73fd10098eafa846e6cd46f7f03`](https://stellar.expert/explorer/testnet/tx/b30ecc145c1d92d6402a68f95f0968cc4897a73fd10098eafa846e6cd46f7f03) |
| After the lock-up, Alice sends Bob 5 (Bob at 95, under the cap) | [`4f58f5c6d16ccd377a8c2f0efdd7518f93b7418630755419856945725a81476a`](https://stellar.expert/explorer/testnet/tx/4f58f5c6d16ccd377a8c2f0efdd7518f93b7418630755419856945725a81476a) |

Refused on testnet, as the scenario expects (the error codes are OpenZeppelin's): issuing 10 HSDR to Dave, a verified investor resident in Germany (`CountryNotAllowed`, 386); issuing 11 more to Bob, past the cap (`MaxBalanceExceeded`, 393); Alice sending Bob 5 during the lock-up (`InsufficientUnlockedBalance`, 399); Alice sending Dave 1 after it (386). `contracts/payouts/src/test_rules.rs` checks the same with the real token, compliance and identity registry contracts.

The lock-up module counts **ledgers**, not seconds: 30 days is about 518,400 ledgers at Stellar's ~5-second ledgers. The demo uses 36 (about 3 minutes) so the scenario can wait it out.

## How to run

**You need:** Rust with the `wasm32v1-none` target, the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (23 or later), Node.js 20+, Python 3, and OpenSSL. Everything runs on testnet with keys the scripts create for you (funded by Friendbot). No secrets are needed or stored in this repo.

**One command:**

```bash
./scripts/demo.sh
```

It builds the contracts, deploys a complete fresh stack to testnet with your own `sp-*` keys on the first run (about 5 minutes; it prints each check as it passes), writes `web/.env`, installs and builds the web app, and starts it at **http://localhost:8799**. Passkeys need a secure context, and `localhost` counts. Open `/` for the investor statement, and the issuer link the server prints (`/issuer#code=…`) for the issuer console. Pay a round from the issuer console, then claim it on the statement.

**Step by step:**

```bash
stellar contract build                       # all contracts → target/wasm32v1-none/release
cargo test -p solidara-payouts               # 23 tests, against the real OZ token + compliance
./scripts/deploy-testnet.sh                  # prints the plan; add --execute to deploy and run the scenario
./scripts/deploy-testnet.sh --execute        # writes deployments/testnet.json; fails loudly if a check fails
./scripts/write-web-env.sh                   # writes web/.env (git-ignored) from your sp-admin key
cd web && npm ci
set -a; . ./.env; set +a
npm run test:server                          # relayer refusal rules + JS claim signer matches the Rust one
npm run demo                                 # builds the app and serves it on :8799
npm run e2e                                  # in another terminal: full passkey flow in headless Chromium
```

`npm run e2e` drives the whole investor flow with Chromium's virtual WebAuthn authenticator: create a passkey wallet, get verified and receive units, receive a rent round, claim it with the passkey, see the on-hold state, and pay a round from the issuer console. Point `CHROME_PATH` at a Chromium or Chrome binary, or run `npx playwright install chromium` first.

**Environment** (`web/.env`, written by `scripts/write-web-env.sh`):

| Variable | What it is |
|---|---|
| `SP_ADMIN_SECRET` | Your testnet `sp-admin` key: issuer and platform agent. Testnet only. |
| `SP_FEE_SECRET` | The relayer's own testnet fee account (`sp-fee`, created by the script). It holds no roles and no tokens. |
| `SP_CLAIM_KEY_HEX` | The demo claim-signing key the deploy script made (`~/.solidara-payouts-claim.key`). |
| `PORT` | Optional, default `8799`. |
| `ISSUER_DEMO_CODE` | The issuer console's code, at least 22 characters. `scripts/write-web-env.sh` makes one and keeps it across runs; without it, the server makes a random one per run. |
| `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE` | Optional, default to public testnet. The RPC URL is also given to the browser, so use a public endpoint, not one with an API key in it. |
| `HOST` | Optional, default `127.0.0.1`. Set it (for example to `0.0.0.0`) only behind a reverse proxy, and have the proxy pass the original Host (`proxy_set_header Host $host` in nginx) so same-site POSTs pass the Origin check. |
| `RELAYER_FORWARD_URL` | Optional. Forward sponsored calls to another relayer, such as SDF's testnet proxy, after the same allow-list checks. |
| `ACCOUNT_WASM_HASH`, `WEBAUTHN_VERIFIER_ADDRESS` | Optional. Smart Account Kit testnet defaults (stellar-accounts v0.8.0). |

## Limits, stated plainly

- A token has one payout asset. Paying in a second currency needs a second module instance.
- The module must be on all three hooks from the first deposit. If it is ever removed from a hook, deposits, claims and pushes stop rather than paying on stale balances. Re-adding it after transfers went unseen would misattribute earnings within that token's pool (never beyond it), so treat removal as permanent.
- There is no time-weighting: a unit bought just before a deposit earns a full share of it, like a dividend record date at the moment of payment.
- Amounts are 128-bit fixed point. A deposit over a very small eligible supply followed by very large balances can overflow; that reverts the transaction instead of miscounting, and the one-whole-unit minimum keeps it far from real use. A deposit is refused if it would already overflow at the current total supply; a very large deposit over a very small eligible supply also caps how far the supply can later grow (a mint past that point reverts).
- Holders who earned before an exclusion keep it, and exclusion is not retroactive. Both are deliberate.
- The demo server is a demo. It has per-address and server-wide hourly limits, a queue cap, and onboards each wallet once, but someone with many fresh wallets can still collect demo units, and a determined flood can keep it busy. Its issuer key and fee key are testnet keys.
- The deploy script passes the demo claim key to the vendored claim signer on the command line, so it is visible to other users of the same machine while it runs. It is a testnet demo key.

## License

MIT for the new code. `vendor/` keeps OpenZeppelin's MIT license.
