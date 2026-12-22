#!/usr/bin/env bash
# Builds the demo images and pushes them to Docker Hub, for release/compose.yaml.
#   docker login
#   HUB=<your docker hub user> ./release/build-and-push.sh          # amd64 (runs on Apple silicon too, emulated)
#   MULTIARCH=1 HUB=... ./release/build-and-push.sh                  # amd64 + arm64 (needs buildx; slower)
set -euo pipefail
cd "$(dirname "$0")"
HUB=${HUB:?set HUB to your Docker Hub user, e.g. HUB=todokaima}
TAG=${TAG:-1.0}
TC=${TESTCLIENT:-$HOME/Desktop/debugEditor-link/link/testlink/testclient}
PLATFORMS=$([ "${MULTIARCH:-}" = 1 ] && echo linux/amd64,linux/arm64 || echo linux/amd64)

build() {   # name, dockerfile, context
  echo "== $HUB/$1:$TAG  ($PLATFORMS)"
  docker buildx build --platform "$PLATFORMS" -t "$HUB/$1:$TAG" -t "$HUB/$1:latest" -f "$2" "$3" --push
}
build acceptance-shop     "$TC/service1/Dockerfile" "$TC/service1"
build acceptance-kitchen  "$TC/service2/Dockerfile" "$TC/service2"
build acceptance-shop-db    db.Dockerfile "$TC/service1/db"
build acceptance-kitchen-db db.Dockerfile "$TC/service2/db"
build acceptance-gateway    gateway.Dockerfile ../local
echo
echo "Pushed. Try it like a judge:  cd release && HUB=$HUB docker compose up -d && docker compose logs tunnel | grep trycloudflare"
