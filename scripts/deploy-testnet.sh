#!/usr/bin/env bash
# Solidara Payouts: deploy a complete RWA token with the payouts module to Stellar TESTNET and run a
# rent-payout scenario end to end, recording every contract ID and transaction hash.
#
#   ./scripts/deploy-testnet.sh             # print the plan only (sends nothing)
#   ./scripts/deploy-testnet.sh --execute   # deploy + run the scenario on testnet
#
# Needs: stellar CLI (>= 23), Rust + `stellar contract build` already run. Keys are fresh `stellar keys`
# identities funded by friendbot (sp-*). Testnet only. Output: deployments/testnet.json.
set -euo pipefail
cd "$(dirname "$0")/.."
MODE="${1:-}"
NET=testnet
W=target/wasm32v1-none/release
SIGN=vendor/oz-rwa-sign-claim/target/release/rwa-sign-claim
OUT=deployments/testnet.json
KEYFILE="${SP_CLAIM_KEY_FILE:-$HOME/.solidara-payouts-claim.key}"
US=840
D=10000000   # both the RWA token and TUSDC use 7 decimals

plan() {
  cat <<EOF
Plan (Stellar $NET):
  keys       sp-admin (issuer + platform operator), sp-cash (issues the TUSDC test dollar),
             sp-treasury, sp-alice, sp-bob (KYC-verified), sp-carol (never verified)
  identity   OpenZeppelin claim topics (KYC=1, AML=2), claim issuer with its own Ed25519 key,
             one identity per investor, identity registry, identity verifier
  token      "Harbor Street Duplex" (HSD, 7 dec) + compliance contract
  payouts    solidara_payouts module on the Transferred / Created / Destroyed hooks, paying in TUSDC
  scenario   mint treasury 600, alice 300, bob 100 · exclude treasury · deposit 1,000 TUSDC "December rent"
             → alice 750, bob 250 · alice claims · treasury → carol MUST fail (unverified)
             · freeze bob: claim MUST fail, push skips him · unfreeze: push pays bob 250
             · alice → bob 100 · deposit 400 TUSDC "January rent" → alice 200, bob 200 (left unclaimed)
EOF
}

if [ "$MODE" != "--execute" ]; then plan; echo; echo "read-only: pass --execute to deploy"; exit 0; fi
[ -f "$W/solidara_payouts.wasm" ] || { echo "build first: stellar contract build"; exit 1; }
[ -x "$SIGN" ] || cargo build -q --release --manifest-path vendor/oz-rwa-sign-claim/Cargo.toml
plan; echo

stellar network use $NET >/dev/null
for k in sp-admin sp-cash sp-treasury sp-alice sp-bob sp-carol; do
  stellar keys address $k >/dev/null 2>&1 || stellar keys generate $k --network $NET --fund >/dev/null
done
ADMIN=$(stellar keys address sp-admin); CASH=$(stellar keys address sp-cash)
if [ ! -s "$KEYFILE" ]; then (umask 077; openssl rand -hex 32 > "$KEYFILE"); fi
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
# run an invoke; prints its return value; remembers its tx hash under $TXKEY when set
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
check() { # label expected actual
  if [ "$2" = "$3" ]; then echo "  ✓ $1 = $3"; else echo "  ✗ $1: expected $2, got $3"; BAD=1; fi
}
expect_fail() { # label cmd...
  if QUIET_FAIL=1 "${@:2}" >/dev/null 2>&1; then echo "  ✗ $1: went through, expected rejection"; BAD=1; else echo "  ✓ $1: rejected"; fi
}

echo "== test dollar (TUSDC, a classic asset wrapped by its Stellar Asset Contract)"
ASSET="TUSDC:$CASH"
TUSDC=$(stellar contract asset deploy --network $NET --source sp-cash --asset "$ASSET" --alias sp-tusdc 2>/dev/null | tail -n1 \
  || stellar contract id asset --network $NET --asset "$ASSET")
for k in sp-admin sp-alice sp-bob sp-carol; do
  stellar tx new change-trust --network $NET --source $k --line "$ASSET" >/dev/null 2>&1 || true
done
stellar tx new payment --network $NET --source sp-cash --destination "$ADMIN" --asset "$ASSET" --amount $((100000*D)) >/dev/null
echo "  TUSDC $TUSDC (100,000 sent to sp-admin)"

echo "== identity layer"
CTI=$(deploy sp-cti rwa_claim_topics_and_issuers_example.wasm -- --admin sp-admin --managers "[\"$ADMIN\"]")
adm $CTI add_claim_topic --claim_topic 1 --operator sp-admin >/dev/null
adm $CTI add_claim_topic --claim_topic 2 --operator sp-admin >/dev/null
ISSUER=$(deploy sp-claim-issuer rwa_claim_issuer_example.wasm -- --owner sp-admin)
adm $CTI add_trusted_issuer --trusted_issuer $ISSUER --claim_topics '[1, 2]' --operator sp-admin >/dev/null
REG=$(deploy sp-identity-registry rwa_identity_registry_example.wasm -- --admin sp-admin --managers "[\"$ADMIN\"]")
PROFILE='[{"map": [{"key": {"symbol": "country"}, "val": {"vec": [{"symbol": "Individual"}, {"vec": [{"symbol": "Residence"}, {"u32": '$US'}]}]}}, {"key": {"symbol": "metadata"}, "val": "void"}]}]'
PUB=""; ALLOWED=0
declare -A IDS
for who in treasury alice bob; do
  # The platform keeps each investor's on-chain identity (owner = sp-admin), as an ERC-3643 agent would.
  ID=$(deploy sp-identity-$who rwa_identity_example.wasm -- --owner sp-admin)
  IDS[$who]=$ID
  for topic in 1 2; do
    out=$("$SIGN" --secret-key "$CLAIM_SK" --claim-issuer "$ISSUER" --identity "$ID" --claim-topic $topic --network testnet)
    data=$(awk '/^--data/{print $2}' <<<"$out"); sig=$(awk '/^--signature/{print $2}' <<<"$out"); PUB=$(awk '/^--public-key/{print $2}' <<<"$out")
    if [ $ALLOWED -lt 2 ]; then adm $ISSUER allow_key --public_key "$PUB" --registry $CTI --claim_topic $topic >/dev/null; ALLOWED=$((ALLOWED+1)); fi
    adm $ID add_claim --topic $topic --scheme 101 --issuer $ISSUER --signature "$sig" --data "$data" \
      --uri "https://solidara.live/claims/testnet/$who/$topic" >/dev/null
  done
  adm $REG add_identity --account sp-$who --identity $ID --initial_profiles "$PROFILE" --operator sp-admin >/dev/null
  echo "  $who verified (KYC + AML, US) identity=$ID"
done
VER=$(deploy sp-identity-verifier rwa_identity_verifier_example.wasm -- --admin sp-admin --manager sp-admin \
  --identity_registry_storage $REG --claim_topics_and_issuers $CTI)

echo "== token + payouts module"
COMP=$(deploy sp-compliance rwa_compliance_example.wasm -- --admin sp-admin --managers '["'$ADMIN'"]')
TOKEN=$(deploy sp-hsd rwa_token_example.wasm -- --name "Harbor Street Duplex" --symbol HSD \
  --admin sp-admin --managers '["'$ADMIN'"]' --compliance $COMP --identity_verifier $VER)
adm $REG bind_token --token $TOKEN --operator sp-admin >/dev/null
adm $COMP bind_token --token $TOKEN --operator sp-admin >/dev/null
PAY=$(deploy sp-payouts solidara_payouts.wasm -- --admin sp-admin --manager sp-admin)
adm $PAY set_compliance_address --token $TOKEN --compliance $COMP --operator sp-admin >/dev/null
for h in Transferred Created Destroyed; do adm $COMP add_module_to --hook $h --module $PAY --operator sp-admin >/dev/null; done
TXKEY=configure adm $PAY configure --token $TOKEN --asset $TUSDC --operator sp-admin >/dev/null
check "payouts module on all three hooks" true "$(adm $PAY is_hooked --token $TOKEN)"
echo "  HSD $TOKEN"; echo "  payouts $PAY"

echo "== scenario"
TXKEY=mint_treasury adm $TOKEN mint --to sp-treasury --amount $((600*D)) --operator sp-admin >/dev/null
TXKEY=mint_alice adm $TOKEN mint --to sp-alice --amount $((300*D)) --operator sp-admin >/dev/null
TXKEY=mint_bob adm $TOKEN mint --to sp-bob --amount $((100*D)) --operator sp-admin >/dev/null
TXKEY=exclude_treasury adm $PAY set_excluded --token $TOKEN --account sp-treasury --excluded true --operator sp-admin >/dev/null
TXKEY=deposit_1 adm $PAY deposit --token $TOKEN --from sp-admin --amount $((1000*D)) --memo "December rent" >/dev/null
check "alice claimable" $((750*D)) "$(adm $PAY claimable --token $TOKEN --account sp-alice | num)"
check "bob claimable" $((250*D)) "$(adm $PAY claimable --token $TOKEN --account sp-bob | num)"
check "treasury claimable (excluded)" 0 "$(adm $PAY claimable --token $TOKEN --account sp-treasury | num)"
cash() { inv --id $TUSDC --source sp-admin -- balance --id "$1" | num; }   # accounts may hold TUSDC from an earlier run
A0=$(cash sp-alice)
TXKEY=claim_alice inv --id $PAY --source sp-alice -- claim --token $TOKEN --holder sp-alice >/dev/null
check "alice TUSDC received by claim" $((750*D)) $(( $(cash sp-alice) - A0 ))
expect_fail "treasury → carol (no identity)" inv --id $TOKEN --source sp-treasury -- transfer --from sp-treasury --to sp-carol --amount $((10*D))
TXKEY=freeze_bob adm $TOKEN set_address_frozen --user_address sp-bob --freeze true --operator sp-admin >/dev/null
expect_fail "frozen bob claims" inv --id $PAY --source sp-bob -- claim --token $TOKEN --holder sp-bob
check "push while bob is frozen pays" 0 "$(adm $PAY push --token $TOKEN --holders '["'$(stellar keys address sp-bob)'"]' --operator sp-admin | num)"
TXKEY=unfreeze_bob adm $TOKEN set_address_frozen --user_address sp-bob --freeze false --operator sp-admin >/dev/null
B0=$(cash sp-bob)
TXKEY=push_bob adm $PAY push --token $TOKEN --holders '["'$(stellar keys address sp-bob)'"]' --operator sp-admin >/dev/null
check "bob TUSDC received by push" $((250*D)) $(( $(cash sp-bob) - B0 ))
TXKEY=transfer_alice_bob inv --id $TOKEN --source sp-alice -- transfer --from sp-alice --to sp-bob --amount $((100*D)) >/dev/null
TXKEY=deposit_2 adm $PAY deposit --token $TOKEN --from sp-admin --amount $((400*D)) --memo "January rent" >/dev/null
check "alice claimable after round 2" $((200*D)) "$(adm $PAY claimable --token $TOKEN --account sp-alice | num)"
check "bob claimable after round 2" $((200*D)) "$(adm $PAY claimable --token $TOKEN --account sp-bob | num)"
TXKEY=""

mkdir -p deployments
TXJSON=$(for k in "${!TX[@]}"; do printf '"%s":"%s",' "$k" "${TX[$k]}"; done | sed 's/,$//')
python3 - "$OUT" <<PY
import json,sys,datetime
json.dump({
  "network":"testnet","deployedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),
  "explorer":"https://stellar.expert/explorer/testnet",
  "admin":"$ADMIN",
  "payouts":"$PAY",
  "token":{"address":"$TOKEN","name":"Harbor Street Duplex","symbol":"HSD","decimals":7},
  "payoutAsset":{"address":"$TUSDC","code":"TUSDC","issuer":"$CASH","decimals":7},
  "compliance":"$COMP","identityVerifier":"$VER","identityRegistry":"$REG","claimTopicsAndIssuers":"$CTI",
  "claimIssuer":"$ISSUER","claimSigningPublicKey":"$PUB",
  "identities":{"treasury":"${IDS[treasury]}","alice":"${IDS[alice]}","bob":"${IDS[bob]}"},
  "accounts":{k:v for k,v in [l.split('=') for l in """$(for k in treasury alice bob carol; do echo "$k=$(stellar keys address sp-$k)"; done)""".split()]},
  "transactions":{${TXJSON}},
  "checksPassed": $([ $BAD = 0 ] && echo True || echo False)
}, open(sys.argv[1],"w"), indent=2)
PY
echo "wrote $OUT"; [ $BAD = 0 ] && echo "ALL CHECKS PASSED" || { echo "SOME CHECKS FAILED"; exit 1; }
