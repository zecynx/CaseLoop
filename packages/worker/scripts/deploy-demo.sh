#!/usr/bin/env bash
# Deploy the official Cloudflare demo instance.
#
# Order is deliberate: apply remote D1 migrations BEFORE deploying the new
# worker code, then build the web bundle (uploaded through ASSETS), then
# deploy. The optional reset reseeds the demo after a successful deploy.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"

D1_BINDING="${D1_BINDING:-DB}"
BASE_URL="${DEMO_BASE_URL:-https://caseloop.wangzixin1113.workers.dev}"

echo "==> Applying D1 migrations (demo)"
pnpm --filter worker exec wrangler d1 migrations apply "$D1_BINDING" --remote --env demo

echo "==> Building web assets"
pnpm --filter web build

echo "==> Deploying demo worker"
pnpm --filter worker exec wrangler deploy --env demo

if [[ -n "${DEMO_RESET_TOKEN:-}" ]]; then
  echo "==> Reseeding demo data"
  curl -fsS -X POST "$BASE_URL/api/demo/reset" \
    -H "Authorization: Bearer $DEMO_RESET_TOKEN"
  echo
else
  echo "Set DEMO_RESET_TOKEN and run:"
  echo "  curl -X POST $BASE_URL/api/demo/reset -H 'Authorization: Bearer \$DEMO_RESET_TOKEN'"
fi
