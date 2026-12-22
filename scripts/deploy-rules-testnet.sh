#!/usr/bin/env bash
# Solidara on Stellar: investor rules. A second token next to the live demo, with OpenZeppelin's T-REX compliance
# modules (v0.8.0) registered beside the payouts module: an allowed-countries list, a cap on what one investor may
# hold, and an initial lock-up on newly issued tokens. Runs a scenario on testnet and records every ID and hash.
#
#   ./scripts/deploy-rules-testnet.sh             # print the plan only (sends nothing)
#   ./scripts/deploy-rules-testnet.sh --execute   # deploy + run the scenario on testnet
#
# Reuses the identity layer, keys and TUSDC from deployments/testnet.json (run deploy-testnet.sh first); the live
# demo token is not touched. Testnet only. Output: deployments/testnet-rules.json.
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-}"
NET=testnet
W=target/wasm32v1-none/release
SIGN=vendor/oz-rwa-sign-claim/target/release/rwa-sign-claim
BASE=deployments/testnet.json
OUT=deployments/testnet-rules.json
KEYFILE="${SP_CLAIM_KEY_FILE:-$HOME/.solidara-payouts-claim.key}"
US=840; DE=276
D=10000000
CAP=100                # the most one investor may hold, in whole tokens
LOCKUP=36              # ledgers (~3 minutes at ~5 s per ledger), short enough to watch end in the demo

plan() {
  cat <<EOF
Plan (Stellar $NET):
  reuse      identity registry, verifier, claim issuer, payouts module, TUSDC and sp-* keys from $BASE
  new        sp-dave: KYC-verified like the others, but resident in Germany (276)
  token      "Harbor Street Duplex · rules" (HSDR) + its own compliance contract, payouts on its three hooks
  rules      country allow: US (840) only · max balance: $CAP per investor · initial lock-up: $LOCKUP ledgers
  scenario   mint alice 60, bob 90 · mint dave 10 MUST fail (country) · mint bob 11 MUST fail (cap)
             · alice → bob 5 MUST fail (locked) · deposit 150 TUSDC → alice claims 60 while locked
             · wait out the lock-up · alice → bob 5 goes through · alice → dave 1 MUST fail (country)
EOF
}

if [ "$MODE" != "--execute" ]; then plan; echo; echo "read-only: pass --execute to deploy"; exit 0; fi
[ -s "$BASE" ] || { echo "run scripts/deploy-testnet.sh --execute first"; exit 1; }
for w in compliance_country_allow compliance_max_balance compliance_initial_lockup_period rwa_compliance_example rwa_token_example rwa_identity_example; do
  [ -f "$W/$w.wasm" ] || { echo "build first: stellar contract build ($w.wasm missing)"; exit 1; }
done
[ -x "$SIGN" ] || cargo build -q --release --manifest-path vendor/oz-rwa-sign-claim/Cargo.toml
[ -s "$KEYFILE" ] || { echo "missing the claim signing key $KEYFILE (made by deploy-testnet.sh)"; exit 1; }
plan; echo

j() { python3 -c "import json,sys; d=json.load(open('$BASE')); print(eval('d'+sys.argv[1]))" "$1"; }
PAY=$(j "['payouts']"); REG=$(j "['identityRegistry']"); VER=$(j "['identityVerifier']")
ISSUER=$(j "['claimIssuer']"); TUSDC=$(j "['payoutAsset']['address']")
stellar network use $NET >/dev/null
ADMIN=$(stellar keys address sp-admin)
stellar keys address sp-dave >/dev/null 2>&1 || stellar keys generate sp-dave --network $NET --fund >/dev/null
CLAIM_SK=$(tr -d '\n' < "$KEYFILE")

LOG=$(mktemp); trap 'rm -f "$LOG"' EXIT
declare -A TX
deploy() { # alias wasm [-- ctor args...]
  local alias=$1 wasm=$2; shift 2
  local id
  id=$(stellar contract deploy --network $NET --source sp-admin --alias "$alias" --wasm "$W/$wasm" "$@" 2>"$LOG" | tail -n1)
  [[ "$id" =~ ^C[A-Z0-9]{55}$ ]] || { echo "deploy $alias failed:" >&2; sed -n '1,25p' "$LOG" >&2; exit 1; }
  echo "$id"
}
inv() {
  local out rc=0
  out=$(stellar contract invoke --network $NET "$@" 2>"$LOG") || rc=$?
  if [ $rc -ne 0 ]; then [ -n "${QUIET_FAIL:-}" ] || sed -n '1,25p' "$LOG" >&2; return $rc; fi
  if [ -n "${TXKEY:-}" ]; then TX[$TXKEY]=$(grep -oE '[0-9a-f]{64}' "$LOG" | tail -n1 || true); fi
  printf '%s' "$out"
}
adm() { local id=$1; shift; inv --id "$id" --source sp-admin -- "$@"; }
num() { tr -d '"' ; }
BAD=0
check() { if [ "$2" = "$3" ]; then echo "  ✓ $1 = $3"; else echo "  ✗ $1: expected $2, got $3"; BAD=1; fi; }
expect_fail() { if QUIET_FAIL=1 "${@:2}" >/dev/null 2>&1; then echo "  ✗ $1: went through, expected rejection"; BAD=1; else echo "  ✓ $1: rejected"; fi; }

echo "== dave: verified, resident in Germany"
DAVE_ID=$(deploy sp-identity-dave rwa_identity_example.wasm -- --owner sp-admin)
for topic in 1 2; do
  out=$("$SIGN" --secret-key "$CLAIM_SK" --claim-issuer "$ISSUER" --identity "$DAVE_ID" --claim-topic $topic --network testnet)
  data=$(awk '/^--data/{print $2}' <<<"$out"); sig=$(awk '/^--signature/{print $2}' <<<"$out")
  adm $DAVE_ID add_claim --topic $topic --scheme 101 --issuer $ISSUER --signature "$sig" --data "$data" \
    --uri "https://solidara.live/claims/testnet/dave/$topic" >/dev/null
done
PROFILE_DE='[{"map": [{"key": {"symbol": "country"}, "val": {"vec": [{"symbol": "Individual"}, {"vec": [{"symbol": "Residence"}, {"u32": '$DE'}]}]}}, {"key": {"symbol": "metadata"}, "val": "void"}]}]'
adm $REG add_identity --account sp-dave --identity $DAVE_ID --initial_profiles "$PROFILE_DE" --operator sp-admin >/dev/null
echo "  identity=$DAVE_ID"

echo "== token, payouts and rules"
COMP=$(deploy sp-compliance-rules rwa_compliance_example.wasm -- --admin sp-admin --managers '["'$ADMIN'"]')
TOKEN=$(deploy sp-hsdr rwa_token_example.wasm -- --name "Harbor Street Duplex · rules" --symbol HSDR \
  --admin sp-admin --managers '["'$ADMIN'"]' --compliance $COMP --identity_verifier $VER)
adm $REG bind_token --token $TOKEN --operator sp-admin >/dev/null
adm $COMP bind_token --token $TOKEN --operator sp-admin >/dev/null
adm $PAY set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
for h in Transferred Created Destroyed; do adm $COMP add_module_to --hook $h --module $PAY --operator sp-admin >/dev/null; done
TXKEY=configure adm $PAY configure --token $TOKEN --asset $TUSDC --operator sp-admin >/dev/null; TXKEY=""

COUNTRY=$(deploy sp-rule-country compliance_country_allow.wasm -- --admin sp-admin --manager sp-admin)
adm $COUNTRY set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
adm $COUNTRY set_identity_registry_storage --token $TOKEN --irs $REG --operator sp-admin >/dev/null
TXKEY=allow_us adm $COUNTRY add_allowed_country --token $TOKEN --country $US --operator sp-admin >/dev/null; TXKEY=""
for h in Transferred Created; do adm $COMP add_module_to --hook $h --module $COUNTRY --operator sp-admin >/dev/null; done

MAXB=$(deploy sp-rule-max-balance compliance_max_balance.wasm -- --admin sp-admin --manager sp-admin)
adm $MAXB set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
adm $MAXB set_identity_registry_storage --token $TOKEN --irs $REG --operator sp-admin >/dev/null
TXKEY=set_cap adm $MAXB set_max_balance --token $TOKEN --max $((CAP*D)) --operator sp-admin >/dev/null; TXKEY=""
adm $MAXB mark_preset_completed --token $TOKEN --operator sp-admin >/dev/null
for h in Transferred Created Destroyed; do adm $COMP add_module_to --hook $h --module $MAXB --operator sp-admin >/dev/null; done

LOCK=$(deploy sp-rule-lockup compliance_initial_lockup_period.wasm -- --admin sp-admin --manager sp-admin)
adm $LOCK set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
TXKEY=set_lockup adm $LOCK set_lockup_period --token $TOKEN --period $LOCKUP --operator sp-admin >/dev/null; TXKEY=""
adm $LOCK mark_preset_completed --token $TOKEN --operator sp-admin >/dev/null
for h in Transferred Created Destroyed; do adm $COMP add_module_to --hook $h --module $LOCK --operator sp-admin >/dev/null; done
echo "  HSDR $TOKEN"; echo "  country $COUNTRY · max balance $MAXB · lock-up $LOCK"

echo "== scenario"
TXKEY=mint_alice adm $TOKEN mint --to sp-alice --amount $((60*D)) --operator sp-admin >/dev/null
TXKEY=mint_bob adm $TOKEN mint --to sp-bob --amount $((90*D)) --operator sp-admin >/dev/null; TXKEY=""
expect_fail "mint 10 to dave (Germany)" adm $TOKEN mint --to sp-dave --amount $((10*D)) --operator sp-admin
expect_fail "mint 11 more to bob (past the $CAP cap)" adm $TOKEN mint --to sp-bob --amount $((11*D)) --operator sp-admin
expect_fail "alice → bob 5 during the lock-up" inv --id $TOKEN --source sp-alice -- transfer --from sp-alice --to sp-bob --amount $((5*D))
TXKEY=deposit adm $PAY deposit --token $TOKEN --from sp-admin --amount $((150*D)) --memo "Rules demo rent" >/dev/null
cash() { inv --id $TUSDC --source sp-admin -- balance --id "$1" | num; }
A0=$(cash sp-alice)
TXKEY=claim_alice_locked inv --id $PAY --source sp-alice -- claim --token $TOKEN --holder sp-alice >/dev/null; TXKEY=""
check "alice's rent while her tokens are locked" $((60*D)) $(( $(cash sp-alice) - A0 ))
echo "  waiting out the lock-up ($LOCKUP ledgers)…"
sleep $(( LOCKUP * 6 + 10 ))
TXKEY=transfer_after_lockup inv --id $TOKEN --source sp-alice -- transfer --from sp-alice --to sp-bob --amount $((5*D)) >/dev/null; TXKEY=""
check "bob after the transfer" $((95*D)) "$(adm $TOKEN balance --account sp-bob | num)"
expect_fail "alice → dave 1 (Germany)" inv --id $TOKEN --source sp-alice -- transfer --from sp-alice --to sp-dave --amount $((1*D))

TXJSON=$(for k in "${!TX[@]}"; do printf '"%s":"%s",' "$k" "${TX[$k]}"; done | sed 's/,$//')
python3 - "$OUT" <<PY
import json,sys,datetime
json.dump({
  "network":"testnet","deployedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),
  "explorer":"https://stellar.expert/explorer/testnet",
  "token":{"address":"$TOKEN","name":"Harbor Street Duplex · rules","symbol":"HSDR","decimals":7},
  "compliance":"$COMP","payouts":"$PAY",
  "rules":{"countryAllow":{"address":"$COUNTRY","allowed":[$US]},"maxBalance":{"address":"$MAXB","max":$((CAP*D))},
           "initialLockup":{"address":"$LOCK","ledgers":$LOCKUP}},
  "dave":{"account":"$(stellar keys address sp-dave)","identity":"$DAVE_ID","residence":$DE},
  "transactions":{${TXJSON}},
  "checksPassed": $([ $BAD = 0 ] && echo True || echo False)
}, open(sys.argv[1],"w"), indent=2)
PY
echo "wrote $OUT"; [ $BAD = 0 ] && echo "ALL CHECKS PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
