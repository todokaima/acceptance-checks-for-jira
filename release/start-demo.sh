#!/usr/bin/env bash
# For judges: starts the demo services from Docker Hub (shop, kitchen, their databases, Kafka, the gateway and a
# Cloudflare quick tunnel), waits for the tunnel, and prints the two rows to add to the knowledge store page.
# With ../local/.env (ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN, ATLASSIAN_SITE) it writes them itself.
#
#   ./release/start-demo.sh [PROJECT]        # PROJECT: the Jira project key, default SHOP
#   docker compose -f release/compose.yaml down     # stop
set -uo pipefail
cd "$(dirname "$0")"
PROJECT=${1:-SHOP}

docker compose up -d || { echo "docker compose failed: is Docker running?"; exit 1; }

echo "waiting for the tunnel address ..."
URL=""
for _ in $(seq 1 60); do
  URL=$(docker compose logs tunnel 2>/dev/null | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' | tail -1)
  [ -n "$URL" ] && break
  sleep 2
done
[ -z "$URL" ] && { echo "no tunnel address yet: run  docker compose logs tunnel  in release/"; exit 1; }

echo
echo "  tunnel: $URL"
echo
if [ -f ../local/.env ]; then
  set -a; . ../local/.env; set +a
  python3 ../local/set_gateway.py "$URL" --project "$PROJECT" --name Judge --env local-judge || true
else
  echo "Add these two rows to the table on the Confluence page \"$PROJECT knowledge store\":"
  echo
  echo "   env.local-judge.label    | Judge's laptop"
  echo "   env.local-judge.gateway  | $URL"
  echo
fi
echo "Then in the panel: ☰ → ⟳ Reload from the store → env \"Judge's laptop\" → ▶ Run flow."
echo
echo "waiting until the address answers (a new address can take a few minutes) ..."
for _ in $(seq 1 60); do
  if curl -s -m 5 -o /dev/null -w '%{http_code}' "$URL/shop/products" 2>/dev/null | grep -q 200; then
    echo "  ready: $URL/shop/products answers"; exit 0
  fi
  sleep 10
done
echo "  not answering yet: try  curl $URL/shop/products  in a few minutes (the services are running)"
