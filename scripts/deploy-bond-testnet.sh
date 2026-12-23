#!/usr/bin/env bash
# A bond on Stellar testnet: coupons as ordinary payouts, then principal repaid at maturity through the same engine.
# Separate from the live demo: its own Payouts instance (the bond-terms build), token and compliance contract;
# reuses the identity registry, verifier, TUSDC and sp-* keys from deployments/testnet.json.
#   scripts/deploy-bond-testnet.sh            plan only
#   scripts/deploy-bond-testnet.sh --execute  deploy and run the scenario; writes deployments/testnet-bond.json
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-}"
NET=testnet
W=target/wasm32v1-none/release
BASE=deployments/testnet.json
OUT=deployments/testnet-bond.json
D=10000000            # 7 decimals, for the note and TUSDC alike
FACE=10               # TUSDC repaid per note
WAIT=180              # seconds from terms to maturity, short enough to watch in a demo

plan() {
  cat <<PLAN
Plan (Stellar $NET):
  reuse      identity registry, verifier, TUSDC and sp-* keys from $BASE (the live demo is not touched)
  new        Payouts module with bond terms · token "Solidara Example Note 2027" (SNOTE) + its compliance contract
  terms      maturity = now + ${WAIT}s · principal $FACE TUSDC per note
  scenario   mint alice 60, bob 40 · coupon 50 TUSDC → alice 30, bob 20
             · mature before the date MUST fail · wait · mature → issuer pays exactly 1,000 TUSDC
             · alice claims 30 + 600, bob 20 + 400 · a deposit after maturity MUST fail
PLAN
}
if [ "$MODE" != "--execute" ]; then plan; echo; echo "read-only: pass --execute to deploy"; exit 0; fi
[ -s "$BASE" ] || { echo "run scripts/deploy-testnet.sh --execute first"; exit 1; }
for w in solidara_payouts rwa_compliance_example rwa_token_example; do
  [ -f "$W/$w.wasm" ] || { echo "build first: stellar contract build ($w.wasm missing)"; exit 1; }
done
plan; echo

j() { python3 -c "import json,sys; d=json.load(open('$BASE')); print(eval('d'+sys.argv[1]))" "$1"; }
REG=$(j "['identityRegistry']"); VER=$(j "['identityVerifier']"); TUSDC=$(j "['payoutAsset']['address']")
stellar network use $NET >/dev/null
ADMIN=$(stellar keys address sp-admin)

LOG=$(mktemp); trap 'rm -f "$LOG"' EXIT
declare -A TX
deploy() {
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
cash() { inv --id $TUSDC --source sp-admin -- balance --id "$1" | num; }

echo "== payouts (bond build), token and compliance"
PAY=$(deploy sp-payouts-bond solidara_payouts.wasm -- --admin sp-admin --manager sp-admin)
COMP=$(deploy sp-compliance-bond rwa_compliance_example.wasm -- --admin sp-admin --managers '["'$ADMIN'"]')
TOKEN=$(deploy sp-snote rwa_token_example.wasm -- --name "Solidara Example Note 2027" --symbol SNOTE \
  --admin sp-admin --managers '["'$ADMIN'"]' --compliance $COMP --identity_verifier $VER)
adm $REG bind_token --token $TOKEN --operator sp-admin >/dev/null
adm $COMP bind_token --token $TOKEN --operator sp-admin >/dev/null
adm $PAY set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
for h in Transferred Created Destroyed; do adm $COMP add_module_to --hook $h --module $PAY --operator sp-admin >/dev/null; done
TXKEY=configure adm $PAY configure --token $TOKEN --asset $TUSDC --operator sp-admin >/dev/null; TXKEY=""
MATURITY=$(( $(date +%s) + WAIT ))
TXKEY=set_terms adm $PAY set_terms --token $TOKEN --maturity $MATURITY --principal_per_unit $((FACE*D)) --operator sp-admin >/dev/null; TXKEY=""
echo "  SNOTE $TOKEN · payouts $PAY · maturity $(date -u -d @$MATURITY +%FT%TZ)"

echo "== scenario"
TXKEY=mint_alice adm $TOKEN mint --to sp-alice --amount $((60*D)) --operator sp-admin >/dev/null
TXKEY=mint_bob adm $TOKEN mint --to sp-bob --amount $((40*D)) --operator sp-admin >/dev/null; TXKEY=""
TXKEY=coupon adm $PAY deposit --token $TOKEN --from sp-admin --amount $((50*D)) --memo "Coupon 1 (5%)" >/dev/null; TXKEY=""
check "alice's coupon" $((30*D)) "$(adm $PAY claimable --token $TOKEN --account sp-alice | num)"
expect_fail "repay before maturity" adm $PAY mature --token $TOKEN --from sp-admin --memo "Principal"
left=$(( MATURITY - $(date +%s) + 15 )); [ $left -gt 0 ] && { echo "  waiting ${left}s for maturity…"; sleep $left; }
I0=$(cash sp-admin)
TXKEY=mature adm $PAY mature --token $TOKEN --from sp-admin --memo "Principal at maturity" >/dev/null; TXKEY=""
check "issuer paid in principal" $((1000*D)) $(( I0 - $(cash sp-admin) ))
A0=$(cash sp-alice); B0=$(cash sp-bob)
TXKEY=claim_alice inv --id $PAY --source sp-alice -- claim --token $TOKEN --holder sp-alice >/dev/null
TXKEY=claim_bob inv --id $PAY --source sp-bob -- claim --token $TOKEN --holder sp-bob >/dev/null; TXKEY=""
check "alice: coupon + principal" $((630*D)) $(( $(cash sp-alice) - A0 ))
check "bob: coupon + principal" $((420*D)) $(( $(cash sp-bob) - B0 ))
expect_fail "a deposit after maturity" adm $PAY deposit --token $TOKEN --from sp-admin --amount $((1*D)) --memo "late"

TXJSON=$(for k in "${!TX[@]}"; do printf '"%s":"%s",' "$k" "${TX[$k]}"; done | sed 's/,$//')
python3 - "$OUT" <<PY
import json,sys,datetime
json.dump({
  "network":"testnet","deployedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),
  "explorer":"https://stellar.expert/explorer/testnet",
  "token":{"address":"$TOKEN","name":"Solidara Example Note 2027","symbol":"SNOTE","decimals":7},
  "compliance":"$COMP","payouts":"$PAY",
  "terms":{"maturity":$MATURITY,"principalPerUnit":$((FACE*D)),"payoutAsset":"$TUSDC"},
  "transactions":{${TXJSON}},
  "checksPassed": $([ $BAD = 0 ] && echo True || echo False)
}, open(sys.argv[1],"w"), indent=2)
PY
echo "wrote $OUT"; [ $BAD = 0 ] && echo "ALL CHECKS PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
