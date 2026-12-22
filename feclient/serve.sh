#!/usr/bin/env bash
# The client in the browser: http://localhost:39993, with ../sessions shared so the page can watch and save them.
#   ./serve.sh                       sessions from ../sessions
#   ./serve.sh --folder ~/flows      another folder (agents edit the same files)
#   PORT=40000 ./serve.sh            another port
set -euo pipefail
cd "$(dirname "$0")"
exec python3 serve.py "$@"
