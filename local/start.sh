#!/usr/bin/env bash
# One command for a developer's laptop: the gateway (all services on one port), ONE Cloudflare quick tunnel to it, and
# the tunnel's address written into the project's knowledge store in Confluence (env.local-<name>.gateway).
# Ctrl+C stops both.
#
#   local/.env holds ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN (read automatically)
#   ./local/start.sh                 # project SHOP, name $USER
#   PROJECT=SHOP NAME=teo ./local/start.sh
set -uo pipefail
cd "$(dirname "$0")"
# The Atlassian email and API token (local/.env, private)
[ -f .env ] && { set -a; . ./.env; set +a; }
PORT=${PORT:-8090}
PROJECT=${PROJECT:-SHOP}
NAME=${NAME:-$USER}
CLOUDFLARED=${CLOUDFLARED:-$HOME/bin/cloudflared}
LOG=$(mktemp -t tunnel.XXXX.log)

cleanup() { kill "$GW" "$TUN" 2>/dev/null; echo; echo "stopped"; }
trap cleanup EXIT INT TERM

python3 gateway.py --port "$PORT" & GW=$!
sleep 1
curl -s "localhost:$PORT/_gateway" >/dev/null || { echo "the gateway didn't start"; exit 1; }

"$CLOUDFLARED" tunnel --url "http://localhost:$PORT" >"$LOG" 2>&1 & TUN=$!
echo "starting the tunnel (log: $LOG) ..."
URL=""
for _ in $(seq 1 30); do
  URL=$(grep -o -m1 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" || true)
  [ -n "$URL" ] && break
  sleep 1
done
[ -z "$URL" ] && { echo "no tunnel address after 30 s: see $LOG"; exit 1; }

echo
echo "  tunnel:  $URL"
python3 set_gateway.py "$URL" --project "$PROJECT" --name "$NAME"

echo "waiting until the address answers (new names can take a minute or two) ..."
for _ in $(seq 1 36); do
  if curl -s -m 5 -o /dev/null -w '%{http_code}' "$URL/_gateway" 2>/dev/null | grep -q 200; then
    echo "  ready:   $URL/_gateway answers"
    break
  fi
  sleep 5
done
echo
curl -s "localhost:$PORT/_gateway"
echo
echo "Running. Leave this terminal open; Ctrl+C stops the gateway and the tunnel."
wait "$TUN"
