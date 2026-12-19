#!/usr/bin/env bash
# One command for the whole demo on Stellar testnet:
#   build the contracts → deploy a fresh stack with your own testnet keys (first run only)
#   → write the server's testnet env → install and build the web app → start it on :8799.
# Re-running reuses your deployment. Pass --fresh to deploy a new stack.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v stellar >/dev/null || { echo "Install the Stellar CLI (>= 23): https://developers.stellar.org/docs/tools/cli"; exit 1; }
command -v node >/dev/null || { echo "Install Node.js 20+"; exit 1; }

echo "== building contracts"
stellar contract build >/dev/null

if [ "${1:-}" = "--fresh" ] || ! stellar keys address sp-admin >/dev/null 2>&1 \
   || ! python3 -c "import json,subprocess,sys; d=json.load(open('deployments/testnet.json')); a=subprocess.run(['stellar','keys','address','sp-admin'],capture_output=True,text=True).stdout.strip(); sys.exit(0 if d.get('admin')==a else 1)" 2>/dev/null; then
  echo "== deploying a fresh stack to testnet with your own sp-* keys (about 5 minutes)"
  ./scripts/deploy-testnet.sh --execute
fi

./scripts/write-web-env.sh
cd web
[ -d node_modules ] || npm ci
set -a; . ./.env; set +a
npm run demo
